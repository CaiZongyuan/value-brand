#!/usr/bin/env bash
# Fioly native Linux server CLI (zero-Docker systemd manager & updater).
set -euo pipefail
umask 077

SELF_PATH=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/$(basename -- "${BASH_SOURCE[0]}")

die() { echo "fioly: $*" >&2; exit 1; }
log() { echo "fioly: $*"; }
warn() { echo "fioly: WARNING: $*" >&2; }

usage() {
  cat <<'EOF'
Usage: fioly [--root <dir>] <command> [options] [args...]

Commands:
  install [version] [--from-archive <tar.gz>]
      Install Fioly natively with systemd (or sandbox mode with FIOLY_NO_SYSTEMD=1).
  update [version] [--from-archive <tar.gz>]
      Download, backup, atomically upgrade, self-update CLI, and auto-rollback on failure.
  status
      Show installed version, release path, service status, PID, live RSS, health, DB size, and Node runtime.
  backup
      Create an online WAL-safe backup (app.sqlite + files/ + fioly.env + SHA256SUMS).
  rollback [backup-dir]
      Verify SHA256SUMS, restore data/config, flip current symlink, and verify health.
  logs [journalctl-args...]
      View service logs (passes through to journalctl -u fioly).
  start | stop | restart
      Control the Fioly service.
  migrate-from-docker [vivian-home] [--from-archive <tar.gz>]
      Safely migrate an existing deploy/vivian.sh Docker instance to native systemd.
  help
      Show this help message.

Environment overrides:
  FIOLY_ROOT          Install root (default: /opt/fioly, or --root)
  FIOLY_DATA_DIR      Data directory (default: /var/lib/fioly)
  FIOLY_ETC_DIR       Config directory (default: /etc/fioly)
  FIOLY_BIN           Installed CLI path (default: /usr/local/bin/fioly)
  FIOLY_USER          Dedicated system user (default: fioly)
  FIOLY_SERVICE       systemd service name (default: fioly)
  FIOLY_PORT          Loopback listen port (default: 4310)
  FIOLY_REPO          GitHub repository (default: CaiZongyuan/value-brand)
  FIOLY_RELEASE_BASE  Custom release mirror URL base (e.g. https://mirror.example/releases/download)
  FIOLY_URL           Public HTTPS origin (e.g. https://fioly.example.com)
  FIOLY_MODULES       Template modules (default: community; or empty)
  FIOLY_ADMIN_EMAIL   Initial admin email (non-interactive install)
  FIOLY_ADMIN_PASSWORD_FILE  File containing initial admin password (12-128 chars)
  FIOLY_NEW_API_URL   Override NEW_API_URL during migrate-from-docker (e.g. http://127.0.0.1:4392)
  FIOLY_SKIP_NODE=1   Skip private Node 24 runtime setup
  FIOLY_NO_SYSTEMD=1  Non-root sandbox mode (manage daemon with PID file instead of systemd)
EOF
}

# --- Global option parsing (supports --root before or after subcommand) ---
ROOT_OVERRIDE=''
ACTION=''
REST_ARGS=()

while (( $# > 0 )); do
  case $1 in
    --root)
      (( $# >= 2 )) || die "--root requires a directory path."
      ROOT_OVERRIDE=$2
      shift 2
      ;;
    --root=*)
      ROOT_OVERRIDE=${1#--root=}
      shift
      ;;
    -h|--help|help)
      if [[ -z $ACTION ]]; then
        usage
        exit 0
      fi
      REST_ARGS+=("$1")
      shift
      ;;
    *)
      if [[ -z $ACTION ]]; then
        ACTION=$1
      else
        REST_ARGS+=("$1")
      fi
      shift
      ;;
  esac
done

[[ -n $ACTION ]] || { usage; exit 0; }

if [[ -n $ROOT_OVERRIDE ]]; then
  FIOLY_ROOT=$ROOT_OVERRIDE
  FIOLY_DATA_DIR=${FIOLY_DATA_DIR:-$FIOLY_ROOT/data}
  FIOLY_ETC_DIR=${FIOLY_ETC_DIR:-$FIOLY_ROOT/etc}
  FIOLY_BIN=${FIOLY_BIN:-$FIOLY_ROOT/bin/fioly}
else
  FIOLY_ROOT=${FIOLY_ROOT:-/opt/fioly}
  FIOLY_DATA_DIR=${FIOLY_DATA_DIR:-/var/lib/fioly}
  FIOLY_ETC_DIR=${FIOLY_ETC_DIR:-/etc/fioly}
  FIOLY_BIN=${FIOLY_BIN:-/usr/local/bin/fioly}
fi

FIOLY_USER=${FIOLY_USER:-fioly}
FIOLY_SERVICE=${FIOLY_SERVICE:-fioly}
FIOLY_PORT=${FIOLY_PORT:-4310}
FIOLY_REPO=${FIOLY_REPO:-CaiZongyuan/value-brand}
FIOLY_NO_SYSTEMD=${FIOLY_NO_SYSTEMD:-0}
FIOLY_SKIP_NODE=${FIOLY_SKIP_NODE:-0}
FIOLY_NODE_VERSION=${FIOLY_NODE_VERSION:-24.18.0}
FIOLY_RELEASE_BASE=${FIOLY_RELEASE_BASE:-}
FIOLY_API_BASE=${FIOLY_API_BASE:-https://api.github.com}
FIOLY_HEALTH_TIMEOUT=${FIOLY_HEALTH_TIMEOUT:-30}
FIOLY_ALLOW_HTTP=${FIOLY_ALLOW_HTTP:-0}
FIOLY_ALLOW_PRERELEASE=${FIOLY_ALLOW_PRERELEASE:-0}

# Temp workspace cleaned up on exit.
WORK_TMP=''
cleanup_tmp() {
  if [[ -n $WORK_TMP && -d $WORK_TMP ]]; then
    rm -rf -- "$WORK_TMP"
  fi
}
trap cleanup_tmp EXIT

make_work_tmp() {
  if [[ -z $WORK_TMP ]]; then
    WORK_TMP=$(mktemp -d "${TMPDIR:-/tmp}/fioly-work.XXXXXXXX")
  fi
}

# --- Dependency & privilege checks ---
require_commands() {
  local missing=() tool
  for tool in "$@"; do
    command -v "$tool" >/dev/null 2>&1 || missing+=("$tool")
  done
  (( ${#missing[@]} == 0 )) || die "Install missing commands: ${missing[*]}."
}

require_systemd_privs() {
  [[ $FIOLY_NO_SYSTEMD == 1 ]] && return 0
  require_commands systemctl
  if (( EUID != 0 )); then
    die "Root privileges required for system installation (run with sudo, or use --root with FIOLY_NO_SYSTEMD=1)."
  fi
}

acquire_lock() {
  mkdir -p -- "$FIOLY_DATA_DIR"
  exec 9>"$FIOLY_DATA_DIR/.lock"
  flock -n 9 || die "Another fioly operation holds the lock ($FIOLY_DATA_DIR/.lock)."
}

# --- Env file helpers (raw KEY=value, never eval/source) ---
env_field() {
  local file=$1 key=$2
  [[ -f $file ]] || return 0
  sed -n "s/^${key}=//p" "$file" | tail -n 1 | tr -d '\r'
}

load_env_file() {
  local file=$1 line key val
  [[ -f $file ]] || die "Missing environment file: $file"
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    [[ -z $line || $line == '#'* ]] && continue
    [[ $line == *=* ]] || continue
    key=${line%%=*}
    val=${line#*=}
    if [[ $key =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
      export "${key}=${val}"
    fi
  done < "$file"
}

get_port() {
  local p=''
  if [[ -f "$FIOLY_ETC_DIR/fioly.env" ]]; then
    p=$(env_field "$FIOLY_ETC_DIR/fioly.env" PORT)
  fi
  echo "${p:-$FIOLY_PORT}"
}

rand_hex_32() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    od -An -tx1 -N32 /dev/urandom | tr -d ' \t\r\n'
  fi
}

json_escape() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\t'/\\t}
  s=${s//$'\r'/\\r}
  s=${s//$'\n'/\\n}
  printf '%s' "$s"
}

# --- Semver helpers ---
SEMVER_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-([0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*))?$'

normalize_version() {
  local raw=$1
  raw=${raw#server-}
  raw="v${raw#v}"
  echo "$raw"
}

valid_semver() {
  [[ $1 =~ $SEMVER_RE ]]
}

# Prints -1 if $1 < $2, 0 if equal, 1 if $1 > $2.
semver_cmp() {
  local a=$1 b=$2
  [[ $a =~ $SEMVER_RE ]] || die "Invalid version: $a"
  local a_maj=${BASH_REMATCH[1]} a_min=${BASH_REMATCH[2]} a_pat=${BASH_REMATCH[3]} a_pre=${BASH_REMATCH[5]:-}
  [[ $b =~ $SEMVER_RE ]] || die "Invalid version: $b"
  local b_maj=${BASH_REMATCH[1]} b_min=${BASH_REMATCH[2]} b_pat=${BASH_REMATCH[3]} b_pre=${BASH_REMATCH[5]:-}

  if (( 10#$a_maj != 10#$b_maj )); then
    (( 10#$a_maj < 10#$b_maj )) && echo -1 || echo 1
    return
  fi
  if (( 10#$a_min != 10#$b_min )); then
    (( 10#$a_min < 10#$b_min )) && echo -1 || echo 1
    return
  fi
  if (( 10#$a_pat != 10#$b_pat )); then
    (( 10#$a_pat < 10#$b_pat )) && echo -1 || echo 1
    return
  fi
  if [[ -z $a_pre && -z $b_pre ]]; then
    echo 0; return
  fi
  if [[ -z $a_pre ]]; then
    echo 1; return
  fi
  if [[ -z $b_pre ]]; then
    echo -1; return
  fi
  local -a pa pb
  IFS=. read -ra pa <<< "$a_pre"
  IFS=. read -ra pb <<< "$b_pre"
  local i=0 len=${#pa[@]}
  (( ${#pb[@]} > len )) && len=${#pb[@]}
  for (( i = 0; i < len; i++ )); do
    if (( i >= ${#pa[@]} )); then echo -1; return; fi
    if (( i >= ${#pb[@]} )); then echo 1; return; fi
    local x=${pa[i]} y=${pb[i]}
    if [[ $x =~ ^[0-9]+$ && $y =~ ^[0-9]+$ ]]; then
      if (( 10#$x != 10#$y )); then
        (( 10#$x < 10#$y )) && echo -1 || echo 1
        return
      fi
    else
      if [[ $x != "$y" ]]; then
        [[ $x < $y ]] && echo -1 || echo 1
        return
      fi
    fi
  done
  echo 0
}

read_pkg_version() {
  local pkg=$1 ver
  [[ -f $pkg ]] || return 1
  ver=$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' "$pkg" | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/')
  [[ -n $ver ]] || return 1
  normalize_version "$ver"
}

installed_version() {
  if [[ -f "$FIOLY_ROOT/current/version" ]]; then
    tr -d '\r\n' < "$FIOLY_ROOT/current/version"
  elif [[ -f "$FIOLY_ROOT/current/package.json" ]]; then
    read_pkg_version "$FIOLY_ROOT/current/package.json"
  else
    echo ""
  fi
}

# --- Permissions & system user ---
ensure_readable_tree() {
  local path=$1
  chmod -R a+rX -- "$path"
}

ensure_system_user() {
  [[ $FIOLY_NO_SYSTEMD == 1 ]] && return 0
  if ! id -u "$FIOLY_USER" >/dev/null 2>&1; then
    log "Creating system user $FIOLY_USER..."
    useradd --system --no-create-home --shell /usr/sbin/nologin "$FIOLY_USER"
  fi
}

fix_data_ownership() {
  mkdir -p -- "$FIOLY_DATA_DIR" "$FIOLY_DATA_DIR/backups"
  chmod 700 -- "$FIOLY_DATA_DIR" "$FIOLY_DATA_DIR/backups"
  [[ $FIOLY_NO_SYSTEMD == 1 ]] && return 0
  chown "$FIOLY_USER:$FIOLY_USER" -- "$FIOLY_DATA_DIR"
  chown root:root -- "$FIOLY_DATA_DIR/backups"
  local item
  shopt -s nullglob dotglob
  for item in "$FIOLY_DATA_DIR"/*; do
    case $(basename -- "$item") in
      backups|.lock) continue ;;
    esac
    chown -R "$FIOLY_USER:$FIOLY_USER" -- "$item"
  done
  shopt -u nullglob dotglob
}

# --- Service management (systemd vs FIOLY_NO_SYSTEMD=1 PID sandbox) ---
pid_file() { echo "$FIOLY_DATA_DIR/fioly.pid"; }
log_file() { echo "$FIOLY_DATA_DIR/fioly.log"; }

install_systemd_unit() {
  [[ $FIOLY_NO_SYSTEMD == 1 ]] && return 0
  local unit="/etc/systemd/system/${FIOLY_SERVICE}.service"
  local tmp_unit
  tmp_unit=$(mktemp "${unit}.tmp.XXXXXXXX")
  cat > "$tmp_unit" <<EOF
[Unit]
Description=Fioly Personal & Community AI Server
Documentation=https://github.com/CaiZongyuan/value-brand/blob/main/docs/self-hosting.md
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${FIOLY_USER}
Group=${FIOLY_USER}
EnvironmentFile=${FIOLY_ETC_DIR}/fioly.env
WorkingDirectory=${FIOLY_ROOT}/current
ExecStart=${FIOLY_ROOT}/current/value-brand-control --instance
Restart=on-failure
RestartSec=3
TimeoutStopSec=60
LimitNOFILE=65536

# Security hardening
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
NoNewPrivileges=true
ReadWritePaths=${FIOLY_DATA_DIR}

[Install]
WantedBy=multi-user.target
EOF
  chmod 644 "$tmp_unit"
  mv -f "$tmp_unit" "$unit"
  systemctl daemon-reload
  systemctl enable "$FIOLY_SERVICE" >/dev/null 2>&1 || true
}

service_pid() {
  if [[ $FIOLY_NO_SYSTEMD == 1 ]]; then
    local pf pid
    pf=$(pid_file)
    if [[ -f $pf ]]; then
      pid=$(tr -d '\r\n' < "$pf")
      if [[ $pid =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
        echo "$pid"
        return 0
      fi
    fi
    echo "0"
    return 0
  fi
  systemctl show -p MainPID --value "$FIOLY_SERVICE" 2>/dev/null || echo "0"
}

service_state() {
  if [[ $FIOLY_NO_SYSTEMD == 1 ]]; then
    local pid
    pid=$(service_pid)
    if [[ $pid != 0 ]]; then echo "active"; else echo "inactive"; fi
    return 0
  fi
  systemctl is-active "$FIOLY_SERVICE" 2>/dev/null || true
}

service_is_active() {
  [[ $(service_state) == active ]]
}

service_start() {
  if [[ $FIOLY_NO_SYSTEMD == 1 ]]; then
    if service_is_active; then
      return 0
    fi
    [[ -x "$FIOLY_ROOT/current/value-brand-control" ]] || die "No installed binary at $FIOLY_ROOT/current/value-brand-control"
    mkdir -p -- "$FIOLY_DATA_DIR"
    local lf pf
    lf=$(log_file)
    pf=$(pid_file)
    (
      load_env_file "$FIOLY_ETC_DIR/fioly.env"
      cd "$FIOLY_ROOT/current"
      nohup "$FIOLY_ROOT/current/value-brand-control" --instance >>"$lf" 2>&1 </dev/null 9>&- &
      echo $! > "$pf"
    )
    return 0
  fi
  systemctl start "$FIOLY_SERVICE"
}

service_stop() {
  if [[ $FIOLY_NO_SYSTEMD == 1 ]]; then
    local pf pid i
    pf=$(pid_file)
    if [[ -f $pf ]]; then
      pid=$(tr -d '\r\n' < "$pf")
      if [[ $pid =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
        kill -TERM "$pid" 2>/dev/null || true
        for (( i = 0; i < 40; i++ )); do
          kill -0 "$pid" 2>/dev/null || break
          sleep 0.25
        done
        if kill -0 "$pid" 2>/dev/null; then
          kill -KILL "$pid" 2>/dev/null || true
          sleep 0.2
        fi
      fi
      rm -f -- "$pf"
    fi
    return 0
  fi
  systemctl stop "$FIOLY_SERVICE" 2>/dev/null || true
}

service_restart() {
  if [[ $FIOLY_NO_SYSTEMD == 1 ]]; then
    service_stop
    service_start
    return 0
  fi
  systemctl restart "$FIOLY_SERVICE"
}

wait_for_healthy() {
  local port deadline now state dead_checks=0 restarts=0 info
  port=$(get_port)
  deadline=$(( $(date +%s) + FIOLY_HEALTH_TIMEOUT ))
  while true; do
    state=$(service_state)
    if [[ $state == active ]]; then
      dead_checks=0
      if PORT="$port" "$FIOLY_ROOT/current/value-brand-control" --healthcheck >/dev/null 2>&1; then
        if info=$(curl -fsS --max-time 5 "http://127.0.0.1:${port}/api/server-info" 2>/dev/null) \
          && grep -Eq '"id"[[:space:]]*:[[:space:]]*"[^"]+"' <<< "$info" \
          && grep -Eq '"realtimeSse"[[:space:]]*:[[:space:]]*true' <<< "$info"; then
          return 0
        fi
      fi
    elif [[ $state == activating ]]; then
      if [[ $FIOLY_NO_SYSTEMD != 1 ]]; then
        restarts=$(systemctl show -p NRestarts --value "$FIOLY_SERVICE" 2>/dev/null || echo 0)
        if [[ $restarts =~ ^[0-9]+$ ]] && (( restarts >= 2 )); then
          warn "Service is crash-looping (NRestarts=$restarts)."
          return 1
        fi
      fi
    else
      dead_checks=$((dead_checks + 1))
      if (( dead_checks >= 4 )); then
        warn "Service is not running (state=${state:-unknown})."
        return 1
      fi
    fi
    now=$(date +%s)
    (( now < deadline )) || return 1
    sleep 0.5
  done
}

# --- Private Node 24 runtime (installed ONCE, never touches global Node) ---
node_major_version() {
  local bin=$1 out
  [[ -x $bin ]] || return 1
  out=$("$bin" -v 2>/dev/null) || return 1
  [[ $out =~ ^v([0-9]+)\. ]] || return 1
  echo "${BASH_REMATCH[1]}"
}

ensure_node_runtime() {
  if [[ $FIOLY_SKIP_NODE == 1 ]]; then
    log "Skipping private Node 24 runtime setup (FIOLY_SKIP_NODE=1)."
    return 0
  fi

  local runtime_bin="$FIOLY_ROOT/runtime/bin/node"
  local major
  if major=$(node_major_version "$runtime_bin" 2>/dev/null) && (( major >= 24 )); then
    return 0
  fi

  mkdir -p -- "$FIOLY_ROOT/runtime/node/bin" "$FIOLY_ROOT/runtime/bin"

  # Reuse system Node >=24 via symlink inside private runtime unless forced download.
  if [[ ${FIOLY_FORCE_DOWNLOAD_NODE:-0} != 1 ]]; then
    local sys_node=''
    sys_node=$(PATH="/usr/local/bin:/usr/bin:/bin" command -v node 2>/dev/null || true)
    if [[ -n $sys_node && $sys_node != "$runtime_bin" ]]; then
      if major=$(node_major_version "$sys_node" 2>/dev/null) && (( major >= 24 )); then
        local canonical
        canonical=$(readlink -f "$sys_node")
        ln -sfn "$canonical" "$FIOLY_ROOT/runtime/node/bin/node"
        ln -sfn "../node/bin/node" "$runtime_bin"
        ensure_readable_tree "$FIOLY_ROOT/runtime"
        log "Linked private Node runtime to system Node $("$runtime_bin" -v) ($canonical)."
        return 0
      fi
    fi
  fi

  # Download portable Node 24 tarball with nodejs.org -> npmmirror China fallback.
  local arch node_arch
  arch=$(uname -m)
  case $arch in
    x86_64|amd64) node_arch=x64 ;;
    aarch64|arm64) node_arch=arm64 ;;
    *) die "Unsupported architecture for Node runtime: $arch" ;;
  esac

  make_work_tmp
  local tarball="node-v${FIOLY_NODE_VERSION}-linux-${node_arch}.tar.gz"
  local mirrors=()
  if [[ -n ${FIOLY_NODE_MIRROR:-} ]]; then
    mirrors+=("${FIOLY_NODE_MIRROR%/}/v${FIOLY_NODE_VERSION}")
  else
    mirrors+=(
      "https://nodejs.org/dist/v${FIOLY_NODE_VERSION}"
      "https://npmmirror.com/mirrors/node/v${FIOLY_NODE_VERSION}"
    )
  fi

  local downloaded=0 mirror dl_dir="$WORK_TMP/node-dl"
  mkdir -p -- "$dl_dir"
  for mirror in "${mirrors[@]}"; do
    log "Downloading private Node v${FIOLY_NODE_VERSION} from ${mirror}..."
    if curl -fsSL --connect-timeout 10 --max-time 300 "${mirror}/SHASUMS256.txt" -o "$dl_dir/SHASUMS256.txt" \
      && curl -fsSL --connect-timeout 10 --max-time 300 "${mirror}/${tarball}" -o "$dl_dir/${tarball}"; then
      downloaded=1
      break
    fi
    warn "Node download from ${mirror} failed; trying next mirror..."
    rm -f -- "$dl_dir/SHASUMS256.txt" "$dl_dir/${tarball}"
  done
  (( downloaded == 1 )) || die "Failed to download Node v${FIOLY_NODE_VERSION} from all mirrors."

  local expected actual
  expected=$(awk -v f="$tarball" '$2 == f { print $1; exit }' "$dl_dir/SHASUMS256.txt")
  [[ $expected =~ ^[a-f0-9]{64}$ ]] || die "Missing SHA-256 entry for ${tarball} in SHASUMS256.txt."
  actual=$(sha256sum "$dl_dir/${tarball}" | awk '{print $1}')
  [[ $actual == "$expected" ]] || die "SHA-256 mismatch for ${tarball}."

  local stage="$WORK_TMP/node-stage"
  mkdir -p -- "$stage"
  tar -xzf "$dl_dir/${tarball}" -C "$stage" \
    "node-v${FIOLY_NODE_VERSION}-linux-${node_arch}/bin/node" \
    "node-v${FIOLY_NODE_VERSION}-linux-${node_arch}/LICENSE"
  rm -rf -- "$FIOLY_ROOT/runtime/node"
  mv -- "$stage/node-v${FIOLY_NODE_VERSION}-linux-${node_arch}" "$FIOLY_ROOT/runtime/node"
  ln -sfn "../node/bin/node" "$runtime_bin"
  chmod 755 -- "$FIOLY_ROOT/runtime/node/bin/node"
  ensure_readable_tree "$FIOLY_ROOT/runtime"
  log "Installed private Node runtime $("$runtime_bin" -v) at $FIOLY_ROOT/runtime/node."
}

# --- Release archive resolution, download, checksum & extraction ---
verify_archive_sha256() {
  local archive=$1 sha_file=$2 expected actual
  [[ -f $sha_file ]] || die "Missing SHA-256 checksum file: $sha_file"
  expected=$(awk 'NR==1 { print $1 }' "$sha_file" | tr -d '\r\n' | tr 'A-F' 'a-f')
  [[ $expected =~ ^[a-f0-9]{64}$ ]] || die "Invalid SHA-256 file format: $sha_file"
  actual=$(sha256sum "$archive" | awk '{print $1}')
  [[ $actual == "$expected" ]] || die "SHA-256 verification failed for $(basename -- "$archive") (expected $expected, got $actual)."
}

github_curl() {
  local token=${GH_TOKEN:-${GITHUB_TOKEN:-}}
  if [[ -n $token ]]; then
    curl -fsSL --connect-timeout 15 --max-time 300 \
      -H "Authorization: Bearer ${token}" \
      -H "Accept: application/vnd.github+json" \
      -H "User-Agent: fioly-cli" "$@"
  else
    curl -fsSL --connect-timeout 15 --max-time 300 \
      -H "Accept: application/vnd.github+json" \
      -H "User-Agent: fioly-cli" "$@"
  fi
}

download_curl() {
  local token=${GH_TOKEN:-${GITHUB_TOKEN:-}}
  if [[ -n $token ]]; then
    curl -fsSL --connect-timeout 15 --max-time 300 \
      -H "Authorization: Bearer ${token}" \
      -H "User-Agent: fioly-cli" "$@"
  else
    curl -fsSL --connect-timeout 15 --max-time 300 \
      -H "User-Agent: fioly-cli" "$@"
  fi
}

# Resolves latest release download URL & version into RESOLVED_ARCHIVE_URL, RESOLVED_VERSION.
resolve_latest_remote() {
  local arch=$1 json urls=() best_ver='' best_url='' url ver
  json=$(github_curl "${FIOLY_API_BASE%/}/repos/${FIOLY_REPO}/releases?per_page=30") ||
    die "Failed to query GitHub Releases for ${FIOLY_REPO}. Provide an explicit version or --from-archive."

  if command -v jq >/dev/null 2>&1; then
    local filter='.[] | select(.draft == false'
    if [[ $FIOLY_ALLOW_PRERELEASE != 1 ]]; then
      filter+=' and .prerelease == false'
    fi
    filter+=') | .assets[] | .browser_download_url'
    mapfile -t urls < <(jq -r "$filter" <<< "$json" | grep -E "/fioly-server-v[^/]+-linux-${arch}\.tar\.gz$" || true)
  elif command -v python3 >/dev/null 2>&1; then
    mapfile -t urls < <(python3 -c '
import json, re, sys
allow_pre = sys.argv[1] == "1"
arch = sys.argv[2]
pat = re.compile(r"/fioly-server-v[^/]+-linux-" + re.escape(arch) + r"\.tar\.gz$")
for rel in json.load(sys.stdin):
    if rel.get("draft") or (not allow_pre and rel.get("prerelease")):
        continue
    for a in rel.get("assets", []):
        u = a.get("browser_download_url", "")
        if pat.search(u):
            print(u)
' "$FIOLY_ALLOW_PRERELEASE" "$arch" <<< "$json")
  else
    mapfile -t urls < <(grep -oE "https://[^\"]+/releases/download/(server-)?v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?/fioly-server-v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?-linux-${arch}\.tar\.gz" <<< "$json" || true)
  fi

  for url in "${urls[@]}"; do
    [[ $url =~ /fioly-server-(v[^/]+)-linux-${arch}\.tar\.gz$ ]] || continue
    ver=${BASH_REMATCH[1]}
    valid_semver "$ver" || continue
    if [[ $FIOLY_ALLOW_PRERELEASE != 1 && $ver == *-* ]]; then
      continue
    fi
    if [[ -z $best_ver ]] || [[ $(semver_cmp "$ver" "$best_ver") == 1 ]]; then
      best_ver=$ver
      best_url=$url
    fi
  done

  [[ -n $best_ver && -n $best_url ]] || die "No published fioly-server-*-linux-${arch}.tar.gz release found for ${FIOLY_REPO}."
  if [[ -n $FIOLY_RELEASE_BASE ]]; then
    local rel_path=${best_url#*/releases/download/}
    best_url="${FIOLY_RELEASE_BASE%/}/${rel_path}"
  fi
  RESOLVED_VERSION=$best_ver
  RESOLVED_ARCHIVE_URL=$best_url
}

# Populates ACQUIRED_ARCHIVE and ACQUIRED_VERSION.
acquire_release_archive() {
  local requested_ver=$1 from_archive=$2
  ACQUIRED_ARCHIVE=''
  ACQUIRED_VERSION=''

  if [[ -n $from_archive ]]; then
    [[ -f $from_archive && -r $from_archive ]] || die "Archive not readable: $from_archive"
    if [[ -f "${from_archive}.sha256" ]]; then
      verify_archive_sha256 "$from_archive" "${from_archive}.sha256"
    elif [[ -n ${FIOLY_ARCHIVE_SHA256:-} ]]; then
      local actual
      actual=$(sha256sum "$from_archive" | awk '{print $1}')
      [[ $actual == "${FIOLY_ARCHIVE_SHA256,,}" ]] || die "SHA-256 verification failed for $from_archive."
    fi
    ACQUIRED_ARCHIVE=$from_archive
    if [[ -n $requested_ver ]]; then
      ACQUIRED_VERSION=$(normalize_version "$requested_ver")
      valid_semver "$ACQUIRED_VERSION" || die "Invalid version: $requested_ver"
    fi
    return 0
  fi

  local arch
  case $(uname -m) in
    x86_64|amd64) arch=amd64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) die "Unsupported architecture: $(uname -m)" ;;
  esac

  make_work_tmp
  local dl_dir="$WORK_TMP/release-dl"
  mkdir -p -- "$dl_dir"

  local base_url=${FIOLY_RELEASE_BASE:-https://github.com/${FIOLY_REPO}/releases/download}
  base_url=${base_url%/}

  local candidate_urls=() target_ver=''
  if [[ -n $requested_ver ]]; then
    target_ver=$(normalize_version "$requested_ver")
    valid_semver "$target_ver" || die "Invalid version: $requested_ver"
    local asset="fioly-server-${target_ver}-linux-${arch}.tar.gz"
    if [[ $requested_ver == server-* ]]; then
      candidate_urls+=("${base_url}/server-${target_ver}/${asset}")
    else
      candidate_urls+=("${base_url}/server-${target_ver}/${asset}" "${base_url}/${target_ver}/${asset}")
    fi
  else
    resolve_latest_remote "$arch"
    target_ver=$RESOLVED_VERSION
    candidate_urls+=("$RESOLVED_ARCHIVE_URL")
  fi

  local asset_name="fioly-server-${target_ver}-linux-${arch}.tar.gz"
  local archive_path="$dl_dir/$asset_name"
  local sha_path="${archive_path}.sha256"
  local url downloaded=0
  for url in "${candidate_urls[@]}"; do
    log "Downloading ${url}..."
    if download_curl "${url}.sha256" -o "$sha_path" \
      && download_curl "$url" -o "$archive_path"; then
      downloaded=1
      break
    fi
    rm -f -- "$sha_path" "$archive_path"
  done
  (( downloaded == 1 )) || die "Failed to download ${asset_name} (and .sha256). Check version, network, or set FIOLY_RELEASE_BASE."

  verify_archive_sha256 "$archive_path" "$sha_path"
  ACQUIRED_ARCHIVE=$archive_path
  ACQUIRED_VERSION=$target_ver
}

# Extracts archive into a staging dir and validates contents.
# Sets STAGED_DIR and STAGED_VERSION.
stage_release() {
  local archive=$1 expected_ver=$2
  mkdir -p -- "$FIOLY_ROOT/releases"
  chmod 755 -- "$FIOLY_ROOT" "$FIOLY_ROOT/releases"
  local staging
  staging=$(mktemp -d "$FIOLY_ROOT/releases/.staging-XXXXXXXX")

  tar -xzf "$archive" -C "$staging" || { rm -rf -- "$staging"; die "Failed to extract archive: $archive"; }

  # Support archives with a single top-level directory as well as flat archives.
  if [[ ! -f "$staging/value-brand-control" ]]; then
    local entries=()
    shopt -s nullglob
    entries=("$staging"/*)
    shopt -u nullglob
    if (( ${#entries[@]} == 1 )) && [[ -d ${entries[0]} && -f "${entries[0]}/value-brand-control" ]]; then
      local inner=${entries[0]}
      local inner_items=()
      shopt -s nullglob dotglob
      inner_items=("$inner"/*)
      shopt -u nullglob dotglob
      mv -- "${inner_items[@]}" "$staging/"
      rmdir -- "$inner"
    fi
  fi

  local required
  for required in value-brand-control package.json fioly.sh web/index.html; do
    if [[ ! -e "$staging/$required" ]]; then
      rm -rf -- "$staging"
      die "Incomplete release archive: missing $required"
    fi
  done

  local pkg_ver
  pkg_ver=$(read_pkg_version "$staging/package.json") || {
    rm -rf -- "$staging"
    die "Cannot read version from package.json inside archive."
  }
  valid_semver "$pkg_ver" || {
    rm -rf -- "$staging"
    die "Invalid package.json version: $pkg_ver"
  }
  if [[ -n $expected_ver && $pkg_ver != "$expected_ver" ]]; then
    rm -rf -- "$staging"
    die "Archive version mismatch: expected $expected_ver, archive contains $pkg_ver."
  fi

  printf '%s\n' "$pkg_ver" > "$staging/version"
  chmod 755 -- "$staging/value-brand-control" "$staging/fioly.sh"
  ensure_readable_tree "$staging"

  STAGED_DIR=$staging
  STAGED_VERSION=$pkg_ver
}

promote_staged_release() {
  local staging=$1 version=$2
  local dest="$FIOLY_ROOT/releases/$version"
  if [[ -d $dest ]]; then
    if [[ -L "$FIOLY_ROOT/current" && "$(readlink -f "$FIOLY_ROOT/current")" == "$(readlink -f "$dest")" ]]; then
      rm -rf -- "$staging"
      return 0
    fi
    rm -rf -- "$dest"
  fi
  mv -- "$staging" "$dest"
}

flip_current_symlink() {
  local version=$1
  local tmp_link="$FIOLY_ROOT/.current.next.$$"
  ln -sfn "releases/${version}" "$tmp_link"
  mv -Tf "$tmp_link" "$FIOLY_ROOT/current"
}

install_cli_binary() {
  local src=$1
  [[ -f $src ]] || return 0
  mkdir -p -- "$(dirname -- "$FIOLY_BIN")"
  local tmp_bin
  tmp_bin=$(mktemp "$(dirname -- "$FIOLY_BIN")/.fioly.tmp.XXXXXXXX")
  cp -- "$src" "$tmp_bin"
  chmod 755 -- "$tmp_bin"
  mv -f -- "$tmp_bin" "$FIOLY_BIN"
}

# --- Environment file creation & DB bootstrap ---
ensure_env_file() {
  mkdir -p -- "$FIOLY_ETC_DIR"
  chmod 700 -- "$FIOLY_ETC_DIR"
  local env_file="$FIOLY_ETC_DIR/fioly.env"
  if [[ -s $env_file ]]; then
    chmod 600 -- "$env_file"
    log "Preserving existing configuration: $env_file"
    return 0
  fi

  local url=${FIOLY_URL:-}
  if [[ -z $url ]]; then
    read -rp 'Public HTTPS origin (https://fioly.example.com): ' url || die "Set FIOLY_URL to the public HTTPS origin."
  fi
  url=${url%/}
  if [[ $FIOLY_ALLOW_HTTP == 1 ]]; then
    [[ $url =~ ^https?://[a-zA-Z0-9][a-zA-Z0-9.-]*(:[0-9]{1,5})?$ ]] || die "Invalid origin URL: $url"
  else
    [[ $url =~ ^https://[a-zA-Z0-9][a-zA-Z0-9.-]*(:[0-9]{1,5})?$ ]] || die "Expected an HTTPS origin (https://example.com)."
  fi

  [[ $FIOLY_PORT =~ ^[0-9]{1,5}$ && 10#$FIOLY_PORT -ge 1 && 10#$FIOLY_PORT -le 65535 ]] ||
    die "Set FIOLY_PORT to a valid TCP port (1-65535)."

  local modules=${FIOLY_MODULES:-community}
  [[ $modules == community || $modules == empty ]] || die "Set FIOLY_MODULES to 'community' or 'empty'."

  local auth_secret new_api_session new_api_enc
  auth_secret=$(rand_hex_32)
  new_api_session=$(rand_hex_32)
  new_api_enc=$(rand_hex_32)

  local tmp_env
  tmp_env=$(mktemp "${env_file}.tmp.XXXXXXXX")
  cat > "$tmp_env" <<EOF
# Fioly native server environment (chmod 600)
NODE_ENV=production
VALUE_BRAND_PRODUCT=${VALUE_BRAND_PRODUCT:-vivian}
BETTER_AUTH_URL=${url}
BETTER_AUTH_SECRET=${auth_secret}
NEW_API_SESSION_SECRET=${new_api_session}
NEW_API_ENCRYPTION_KEY=${new_api_enc}
HOST=127.0.0.1
PORT=${FIOLY_PORT}
DATA_DIR=${FIOLY_DATA_DIR}
WEB_DIST_DIR=${FIOLY_ROOT}/current/web
PI_WORKER_PATH=${FIOLY_ROOT}/current/pi-worker.min.mjs
PATH=${FIOLY_ROOT}/runtime/bin:/usr/local/bin:/usr/bin:/bin
MODULES=${modules}
MODEL_GATEWAY=direct
FILE_STORAGE=local
EOF
  if [[ -n ${FIOLY_TRUSTED_ORIGINS:-} ]]; then
    printf 'TRUSTED_ORIGINS=%s\n' "$FIOLY_TRUSTED_ORIGINS" >> "$tmp_env"
  fi
  chmod 600 -- "$tmp_env"
  mv -f -- "$tmp_env" "$env_file"
  log "Generated configuration: $env_file (mode 600)"
}

bootstrap_database() {
  local release_dir=$1
  local db_path="$FIOLY_DATA_DIR/app.sqlite"
  local bin="$release_dir/value-brand-control"
  mkdir -p -- "$FIOLY_DATA_DIR"

  if [[ ! -s $db_path ]]; then
    local email=${FIOLY_ADMIN_EMAIL:-} password='' admin_name=${FIOLY_ADMIN_NAME:-Administrator}
    if [[ -z $email ]]; then
      read -rp 'Administrator email: ' email || die "Set FIOLY_ADMIN_EMAIL to the administrator email."
    fi
    if [[ -n ${FIOLY_ADMIN_PASSWORD_FILE:-} ]]; then
      [[ -f $FIOLY_ADMIN_PASSWORD_FILE && -r $FIOLY_ADMIN_PASSWORD_FILE && -s $FIOLY_ADMIN_PASSWORD_FILE ]] ||
        die "Point FIOLY_ADMIN_PASSWORD_FILE at a readable, nonempty password file."
      password=$(tr -d '\r\n' < "$FIOLY_ADMIN_PASSWORD_FILE")
    else
      read -rsp 'Administrator password (12-128 characters): ' password ||
        die "Set FIOLY_ADMIN_PASSWORD_FILE to a readable password file."
      echo
    fi
    [[ $email != *$'\n'* && $email != *$'\r'* && $password != *$'\n'* && $password != *$'\r'* ]] ||
      die "Expected single-line email and password."
    (( ${#password} >= 12 && ${#password} <= 128 )) ||
      die "Administrator password must be between 12 and 128 characters."

    local bootstrap_tmp
    bootstrap_tmp=$(mktemp "${TMPDIR:-/tmp}/fioly-bootstrap.XXXXXXXX")
    chmod 600 -- "$bootstrap_tmp"
    printf '[{"email":"%s","name":"%s","role":"admin","password":"%s"}]\n' \
      "$(json_escape "$email")" "$(json_escape "$admin_name")" "$(json_escape "$password")" > "$bootstrap_tmp"

    local rc=0
    (
      load_env_file "$FIOLY_ETC_DIR/fioly.env"
      export NODE_ENV=production
      export AUTH_BOOTSTRAP_FILE="$bootstrap_tmp"
      cd "$release_dir"
      "$bin" --bootstrap "$db_path"
    ) || rc=$?
    rm -f -- "$bootstrap_tmp"
    (( rc == 0 )) || die "Database bootstrap failed. Check admin credentials and permissions."
    log "Initialized database and seeded administrator account ($email)."
  else
    (
      load_env_file "$FIOLY_ETC_DIR/fioly.env"
      export NODE_ENV=production
      unset AUTH_BOOTSTRAP_FILE
      cd "$release_dir"
      "$bin" --bootstrap "$db_path"
    ) || die "Database migration check failed."
  fi

  fix_data_ownership
}

# --- Consistent online backup & verification ---
verify_backup() {
  local dir=$1
  [[ -d $dir ]] || die "Backup directory not found: $dir"
  [[ -f "$dir/SHA256SUMS" && -s "$dir/app.sqlite" && -f "$dir/fioly.env" && -s "$dir/version" ]] ||
    die "Incomplete backup directory: $dir"

  (cd -- "$dir" && sha256sum --check --strict SHA256SUMS >/dev/null 2>&1) ||
    die "Backup checksum verification failed: $dir"

  # Ensure every regular file in the backup is accounted for in SHA256SUMS (tamper check).
  local actual_files listed_files
  actual_files=$(cd -- "$dir" && find . -type f ! -name 'SHA256SUMS' | LC_ALL=C sort)
  listed_files=$(sed -E 's/^[0-9a-f]{64} [ *]//' "$dir/SHA256SUMS" | LC_ALL=C sort)
  [[ $actual_files == "$listed_files" ]] ||
    die "Backup manifest mismatch (extra or missing files): $dir"
  grep -Fq './app.sqlite' <<< "$listed_files" || die "Backup missing app.sqlite entry: $dir"
  grep -Fq './fioly.env' <<< "$listed_files" || die "Backup missing fioly.env entry: $dir"
  grep -Fq './version' <<< "$listed_files" || die "Backup missing version entry: $dir"
}

LAST_BACKUP_DIR=''

create_backup() {
  local bin=${1:-$FIOLY_ROOT/current/value-brand-control}
  [[ -x $bin ]] || die "No executable control-plane binary found at $bin"
  [[ -s "$FIOLY_DATA_DIR/app.sqlite" ]] || die "No database found at $FIOLY_DATA_DIR/app.sqlite"
  [[ -f "$FIOLY_ETC_DIR/fioly.env" ]] || die "No configuration found at $FIOLY_ETC_DIR/fioly.env"

  mkdir -p -- "$FIOLY_DATA_DIR/backups"
  chmod 700 -- "$FIOLY_DATA_DIR/backups"
  local backup_dir
  backup_dir=$(mktemp -d "$FIOLY_DATA_DIR/backups/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX")
  chmod 700 -- "$backup_dir"

  "$bin" --backup "$FIOLY_DATA_DIR/app.sqlite" "$backup_dir/app.sqlite" || {
    if [[ $FIOLY_NO_SYSTEMD != 1 ]]; then
      chown -f "$FIOLY_USER:$FIOLY_USER" "$FIOLY_DATA_DIR"/app.sqlite* 2>/dev/null || true
    fi
    rm -rf -- "$backup_dir"
    die "Online SQLite backup failed."
  }
  if [[ $FIOLY_NO_SYSTEMD != 1 ]]; then
    chown -f "$FIOLY_USER:$FIOLY_USER" "$FIOLY_DATA_DIR"/app.sqlite* 2>/dev/null || true
  fi
  chmod 600 -- "$backup_dir/app.sqlite"

  if [[ -d "$FIOLY_DATA_DIR/files" ]]; then
    cp -a -- "$FIOLY_DATA_DIR/files" "$backup_dir/files"
  else
    mkdir -p -- "$backup_dir/files"
  fi
  if [[ -d "$FIOLY_DATA_DIR/agent" ]]; then
    cp -a -- "$FIOLY_DATA_DIR/agent" "$backup_dir/agent"
  fi
  if [[ -f "$FIOLY_DATA_DIR/model-channels.key" ]]; then
    cp -p -- "$FIOLY_DATA_DIR/model-channels.key" "$backup_dir/model-channels.key"
    chmod 600 -- "$backup_dir/model-channels.key"
  fi

  cp -p -- "$FIOLY_ETC_DIR/fioly.env" "$backup_dir/fioly.env"
  chmod 600 -- "$backup_dir/fioly.env"

  local ver
  ver=$(installed_version)
  [[ -n $ver ]] || die "Cannot determine installed version for backup."
  printf '%s\n' "$ver" > "$backup_dir/version"

  (
    cd -- "$backup_dir"
    find . -type f ! -name 'SHA256SUMS' -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > SHA256SUMS
  )
  verify_backup "$backup_dir"
  basename -- "$backup_dir" > "$FIOLY_DATA_DIR/backups/.latest"
  LAST_BACKUP_DIR=$backup_dir
}

restore_data_from_backup() {
  local backup_dir=$1
  rm -f -- "$FIOLY_DATA_DIR/app.sqlite-wal" "$FIOLY_DATA_DIR/app.sqlite-shm" "$FIOLY_DATA_DIR/app.sqlite-journal"
  cp -p -- "$backup_dir/app.sqlite" "$FIOLY_DATA_DIR/app.sqlite"
  chmod 600 -- "$FIOLY_DATA_DIR/app.sqlite"

  rm -rf -- "$FIOLY_DATA_DIR/files"
  if [[ -d "$backup_dir/files" ]]; then
    cp -a -- "$backup_dir/files" "$FIOLY_DATA_DIR/files"
  fi
  if [[ -d "$backup_dir/agent" ]]; then
    rm -rf -- "$FIOLY_DATA_DIR/agent"
    cp -a -- "$backup_dir/agent" "$FIOLY_DATA_DIR/agent"
  fi
  if [[ -f "$backup_dir/model-channels.key" ]]; then
    cp -p -- "$backup_dir/model-channels.key" "$FIOLY_DATA_DIR/model-channels.key"
    chmod 600 -- "$FIOLY_DATA_DIR/model-channels.key"
  fi
  cp -p -- "$backup_dir/fioly.env" "$FIOLY_ETC_DIR/fioly.env"
  chmod 600 -- "$FIOLY_ETC_DIR/fioly.env"
  fix_data_ownership
}

# --- Subcommand: install ---
cmd_install() {
  local version='' from_archive=''
  while (( $# > 0 )); do
    case $1 in
      --from-archive)
        (( $# >= 2 )) || die "--from-archive requires a path."
        from_archive=$2; shift 2 ;;
      --from-archive=*)
        from_archive=${1#--from-archive=}; shift ;;
      -*)
        die "Unknown option for install: $1" ;;
      *)
        [[ -z $version ]] || die "Unexpected argument: $1"
        version=$1; shift ;;
    esac
  done

  require_commands tar gzip sha256sum flock awk sed grep sort curl
  require_systemd_privs
  acquire_lock

  acquire_release_archive "$version" "$from_archive"
  ensure_node_runtime
  ensure_system_user

  stage_release "$ACQUIRED_ARCHIVE" "$ACQUIRED_VERSION"
  local target_ver=$STAGED_VERSION
  promote_staged_release "$STAGED_DIR" "$target_ver"

  flip_current_symlink "$target_ver"
  install_cli_binary "$FIOLY_ROOT/current/fioly.sh"
  ensure_env_file
  bootstrap_database "$FIOLY_ROOT/current"
  install_systemd_unit

  service_restart
  wait_for_healthy || die "Fioly failed health check after installation. Check logs with: fioly logs"

  local url port
  url=$(env_field "$FIOLY_ETC_DIR/fioly.env" BETTER_AUTH_URL)
  port=$(get_port)
  log "Ready: ${url} (${target_ver}, 127.0.0.1:${port})"
}

# --- Subcommand: update ---
cmd_update() {
  local version='' from_archive=''
  while (( $# > 0 )); do
    case $1 in
      --from-archive)
        (( $# >= 2 )) || die "--from-archive requires a path."
        from_archive=$2; shift 2 ;;
      --from-archive=*)
        from_archive=${1#--from-archive=}; shift ;;
      -*)
        die "Unknown option for update: $1" ;;
      *)
        [[ -z $version ]] || die "Unexpected argument: $1"
        version=$1; shift ;;
    esac
  done

  require_commands tar gzip sha256sum flock awk sed grep sort curl cmp
  require_systemd_privs
  acquire_lock

  [[ -L "$FIOLY_ROOT/current" && -x "$FIOLY_ROOT/current/value-brand-control" && -f "$FIOLY_ETC_DIR/fioly.env" ]] ||
    die "Fioly is not installed at $FIOLY_ROOT. Run 'fioly install' first."

  local current_ver prev_target
  current_ver=$(installed_version)
  [[ -n $current_ver ]] || die "Cannot determine currently installed version."
  prev_target=$(readlink "$FIOLY_ROOT/current")

  acquire_release_archive "$version" "$from_archive"
  stage_release "$ACQUIRED_ARCHIVE" "$ACQUIRED_VERSION"
  local target_ver=$STAGED_VERSION

  local cmp_res
  cmp_res=$(semver_cmp "$target_ver" "$current_ver")
  if [[ $cmp_res == -1 ]]; then
    rm -rf -- "$STAGED_DIR"
    die "Refusing to downgrade from ${current_ver} to ${target_ver}. Use 'fioly rollback' instead."
  fi
  if [[ $cmp_res == 0 ]]; then
    rm -rf -- "$STAGED_DIR"
    log "Already running ${current_ver}."
    return 0
  fi

  promote_staged_release "$STAGED_DIR" "$target_ver"

  log "Creating pre-update backup..."
  create_backup "$FIOLY_ROOT/current/value-brand-control"
  local pre_backup=$LAST_BACKUP_DIR
  log "Backup: $pre_backup"

  basename -- "$pre_backup" > "$FIOLY_ROOT/releases/$target_ver/.previous-backup"
  printf '%s\n' "$prev_target" > "$FIOLY_ROOT/previous"

  # Atomic flip + self-update CLI + restart + health verification with full auto-rollback.
  flip_current_symlink "$target_ver"
  install_cli_binary "$FIOLY_ROOT/current/fioly.sh"
  install_systemd_unit

  local update_ok=1
  if ! service_restart || ! wait_for_healthy; then
    update_ok=0
  fi

  if (( update_ok == 0 )); then
    warn "Update to ${target_ver} failed; automatically rolling back to ${current_ver}..."
    service_stop || true
    flip_current_symlink "$current_ver"
    if [[ -f "$FIOLY_ROOT/current/fioly.sh" ]]; then
      install_cli_binary "$FIOLY_ROOT/current/fioly.sh"
    fi
    install_systemd_unit

    # Restore app.sqlite (and files) if mutated or WAL exists from failed candidate.
    if [[ ! -f "$FIOLY_DATA_DIR/app.sqlite" ]] \
      || [[ -e "$FIOLY_DATA_DIR/app.sqlite-wal" ]] \
      || ! cmp -s "$pre_backup/app.sqlite" "$FIOLY_DATA_DIR/app.sqlite"; then
      warn "Restoring database and config from pre-update backup ($pre_backup)..."
      restore_data_from_backup "$pre_backup"
    fi

    rm -rf -- "$FIOLY_ROOT/releases/$target_ver"
    service_start
    if wait_for_healthy; then
      die "Update to ${target_ver} failed and was automatically rolled back to ${current_ver}."
    else
      die "Update to ${target_ver} failed AND automatic rollback health check failed. Inspect logs and restore manually from: $pre_backup"
    fi
  fi

  log "Updated Fioly: ${current_ver} -> ${target_ver}"
}

# --- Subcommand: status ---
cmd_status() {
  require_commands awk curl
  local ver='(not installed)' rel_path='(none)' state pid rss='n/a' port db_size='n/a' node_info='not installed'
  if [[ -L "$FIOLY_ROOT/current" && -d "$FIOLY_ROOT/current" ]]; then
    ver=$(installed_version)
    rel_path=$(readlink -f "$FIOLY_ROOT/current")
  fi
  state=$(service_state)
  pid=$(service_pid)
  if [[ $pid =~ ^[0-9]+$ && $pid -gt 0 && -r "/proc/${pid}/status" ]]; then
    rss=$(awk '/^VmRSS:/ {print $2, $3}' "/proc/${pid}/status" 2>/dev/null || echo 'n/a')
  fi
  port=$(get_port)
  if [[ -f "$FIOLY_DATA_DIR/app.sqlite" ]]; then
    db_size=$(du -h "$FIOLY_DATA_DIR/app.sqlite" | awk '{print $1}')
    if [[ -f "$FIOLY_DATA_DIR/app.sqlite-wal" ]]; then
      local wal_size
      wal_size=$(du -h "$FIOLY_DATA_DIR/app.sqlite-wal" | awk '{print $1}')
      db_size="${db_size} (wal: ${wal_size})"
    fi
  fi
  if [[ -x "$FIOLY_ROOT/runtime/bin/node" ]]; then
    local nver
    nver=$("$FIOLY_ROOT/runtime/bin/node" -v 2>/dev/null || echo 'unknown')
    node_info="$FIOLY_ROOT/runtime/bin/node (${nver})"
  fi

  local health_out='unreachable' info_out='unreachable'
  if health_out=$(curl -fsS --max-time 3 "http://127.0.0.1:${port}/api/health" 2>/dev/null); then
    :
  else
    health_out='unreachable'
  fi
  if info_out=$(curl -fsS --max-time 3 "http://127.0.0.1:${port}/api/server-info" 2>/dev/null); then
    :
  else
    info_out='unreachable'
  fi

  cat <<EOF
Version:      ${ver}
Release:      ${rel_path}
Service:      ${FIOLY_SERVICE} (${state:-unknown})
PID:          ${pid}
Live RSS:     ${rss}
Endpoint:     http://127.0.0.1:${port}
/api/health:  ${health_out}
/api/server-info: ${info_out}
Database:     ${FIOLY_DATA_DIR}/app.sqlite (${db_size})
Node runtime: ${node_info}
EOF
}

# --- Subcommand: backup ---
cmd_backup() {
  require_commands sha256sum flock awk find sort xargs
  acquire_lock
  [[ -x "$FIOLY_ROOT/current/value-brand-control" ]] || die "Fioly is not installed at $FIOLY_ROOT."
  create_backup "$FIOLY_ROOT/current/value-brand-control"
  echo "$LAST_BACKUP_DIR"
}

# --- Subcommand: rollback ---
cmd_rollback() {
  local backup_dir=${1:-}
  (( $# <= 1 )) || die "Usage: fioly rollback [backup-dir]"
  require_commands sha256sum flock awk find sort xargs curl
  require_systemd_privs
  acquire_lock

  if [[ -z $backup_dir ]]; then
    if [[ -f "$FIOLY_ROOT/current/.previous-backup" ]]; then
      backup_dir="$FIOLY_DATA_DIR/backups/$(tr -d '\r\n' < "$FIOLY_ROOT/current/.previous-backup")"
    elif [[ -f "$FIOLY_DATA_DIR/backups/.latest" ]]; then
      backup_dir="$FIOLY_DATA_DIR/backups/$(tr -d '\r\n' < "$FIOLY_DATA_DIR/backups/.latest")"
    else
      die "Specify a backup directory: fioly rollback /path/to/backup"
    fi
  fi

  verify_backup "$backup_dir"
  local target_ver
  target_ver=$(tr -d '\r\n' < "$backup_dir/version")
  [[ -x "$FIOLY_ROOT/releases/$target_ver/value-brand-control" ]] ||
    die "Release ${target_ver} is not present in $FIOLY_ROOT/releases/${target_ver}."

  log "Stopping service for rollback to ${target_ver}..."
  service_stop || true

  if [[ -L "$FIOLY_ROOT/current" ]]; then
    readlink "$FIOLY_ROOT/current" > "$FIOLY_ROOT/previous"
  fi

  restore_data_from_backup "$backup_dir"
  flip_current_symlink "$target_ver"
  if [[ -f "$FIOLY_ROOT/current/fioly.sh" ]]; then
    install_cli_binary "$FIOLY_ROOT/current/fioly.sh"
  fi
  install_systemd_unit

  service_start
  wait_for_healthy || die "Health check failed after rollback to ${target_ver}. Inspect logs with: fioly logs"
  log "Rolled back to ${target_ver} from ${backup_dir}."
}

# --- Subcommand: logs / start / stop / restart ---
cmd_logs() {
  if [[ $FIOLY_NO_SYSTEMD == 1 ]]; then
    local lf
    lf=$(log_file)
    [[ -f $lf ]] || die "No log file at $lf"
    tail -n 100 "$lf"
    return 0
  fi
  require_commands journalctl
  exec journalctl -u "$FIOLY_SERVICE" "$@"
}

cmd_start() {
  require_commands flock curl
  require_systemd_privs
  acquire_lock
  service_start
  wait_for_healthy || die "Fioly failed to become healthy on start."
  log "Started ${FIOLY_SERVICE}."
}

cmd_stop() {
  require_commands flock
  require_systemd_privs
  acquire_lock
  service_stop
  log "Stopped ${FIOLY_SERVICE}."
}

cmd_restart() {
  require_commands flock curl
  require_systemd_privs
  acquire_lock
  service_restart
  wait_for_healthy || die "Fioly failed to become healthy on restart."
  log "Restarted ${FIOLY_SERVICE}."
}

# --- Subcommand: migrate-from-docker ---
cmd_migrate_from_docker() {
  local vivian_home='' from_archive='' version=''
  while (( $# > 0 )); do
    case $1 in
      --from-archive)
        (( $# >= 2 )) || die "--from-archive requires a path."
        from_archive=$2; shift 2 ;;
      --from-archive=*)
        from_archive=${1#--from-archive=}; shift ;;
      --version)
        (( $# >= 2 )) || die "--version requires a tag."
        version=$2; shift 2 ;;
      -*)
        die "Unknown option for migrate-from-docker: $1" ;;
      *)
        [[ -z $vivian_home ]] || die "Unexpected argument: $1"
        vivian_home=$1; shift ;;
    esac
  done

  if [[ -z $vivian_home ]]; then
    local sudo_home=''
    if [[ -n ${SUDO_USER:-} ]]; then
      sudo_home=$(getent passwd "$SUDO_USER" 2>/dev/null | cut -d: -f6 || true)
    fi
    if [[ -n ${VIVIAN_HOME:-} && -d "$VIVIAN_HOME/current" ]]; then
      vivian_home=$VIVIAN_HOME
    elif [[ -n $sudo_home && -d "$sudo_home/.local/share/vivian/current" ]]; then
      vivian_home="$sudo_home/.local/share/vivian"
    else
      vivian_home="$HOME/.local/share/vivian"
    fi
  fi

  require_commands docker tar gzip sha256sum flock awk sed grep sort curl
  require_systemd_privs
  acquire_lock

  local d_cur="$vivian_home/current"
  [[ -d $d_cur && -f "$d_cur/app.env" && -f "$d_cur/instance.env" && -f "$d_cur/volume.env" && -s "$vivian_home/project" ]] ||
    die "Cannot find a valid Docker instance at $vivian_home (expected project + current/{app.env,instance.env,volume.env})."

  local project="vivian-$(tr -d '\r\n' < "$vivian_home/project")"
  local volume_id app_image app_port
  volume_id=$(env_field "$d_cur/volume.env" VOLUME_ID)
  app_image=$(env_field "$d_cur/release.env" APP_IMAGE)
  app_port=$(env_field "$d_cur/instance.env" APP_PORT)
  app_port=${app_port:-$FIOLY_PORT}
  [[ -n $volume_id && -n $app_image ]] || die "Incomplete Docker release metadata in $d_cur."
  docker volume inspect "${volume_id}-app" >/dev/null 2>&1 || die "Docker volume ${volume_id}-app not found."

  # Stage native release & Node runtime BEFORE stopping Docker to minimize downtime.
  if [[ ! -x "$FIOLY_ROOT/current/value-brand-control" || -n $from_archive || -n $version ]]; then
    acquire_release_archive "$version" "$from_archive"
    ensure_node_runtime
    ensure_system_user
    stage_release "$ACQUIRED_ARCHIVE" "$ACQUIRED_VERSION"
    local target_ver=$STAGED_VERSION
    promote_staged_release "$STAGED_DIR" "$target_ver"
    flip_current_symlink "$target_ver"
    install_cli_binary "$FIOLY_ROOT/current/fioly.sh"
  else
    ensure_node_runtime
    ensure_system_user
  fi

  # 1. Safety backup of Docker configs + volume before making any changes.
  mkdir -p -- "$FIOLY_DATA_DIR/backups"
  chmod 700 -- "$FIOLY_DATA_DIR/backups"
  local safety_dir
  safety_dir=$(mktemp -d "$FIOLY_DATA_DIR/backups/pre-migrate-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX")
  chmod 700 -- "$safety_dir"
  cp -p -- "$d_cur/app.env" "$d_cur/instance.env" "$d_cur/release.env" "$d_cur/volume.env" "$safety_dir/"
  log "Creating pre-migration safety backup of Docker volume ${volume_id}-app..."
  docker run --rm --network none --user 0:0 \
    -v "${volume_id}-app:/src:ro" --entrypoint sh "$app_image" \
    -ec 'cd /src && tar -czf - .' > "$safety_dir/docker-app-data.tar.gz"
  (
    cd -- "$safety_dir"
    sha256sum app.env instance.env release.env volume.env docker-app-data.tar.gz > SHA256SUMS
    sha256sum --check --strict SHA256SUMS >/dev/null
  )
  log "Safety backup verified: $safety_dir"

  # 2. Stop Docker app container cleanly (flushes SQLite WAL; leaves new-api running if active).
  log "Stopping Docker app container (${project}-app-1)..."
  if docker ps -q --filter "label=com.docker.compose.project=${project}" --filter "label=com.docker.compose.service=app" | grep -q .; then
    docker stop -t 60 "${project}-app-1" >/dev/null
  fi

  # 3. Copy quiesced /data from Docker volume to $FIOLY_DATA_DIR.
  log "Copying /data from Docker volume ${volume_id}-app to ${FIOLY_DATA_DIR}..."
  rm -f -- "$FIOLY_DATA_DIR/app.sqlite" "$FIOLY_DATA_DIR/app.sqlite-wal" "$FIOLY_DATA_DIR/app.sqlite-shm"
  rm -rf -- "$FIOLY_DATA_DIR/files" "$FIOLY_DATA_DIR/agent"
  docker run --rm --network none --user 0:0 \
    -v "${volume_id}-app:/src:ro" --entrypoint sh "$app_image" \
    -ec 'cd /src && tar -cpf - .' | tar -xpf - -C "$FIOLY_DATA_DIR"
  [[ -s "$FIOLY_DATA_DIR/app.sqlite" ]] || die "Copied data directory is missing app.sqlite."

  # 4. Build $FIOLY_ETC_DIR/fioly.env preserving ALL secrets & settings.
  mkdir -p -- "$FIOLY_ETC_DIR"
  chmod 700 -- "$FIOLY_ETC_DIR"
  local tmp_env
  tmp_env=$(mktemp "$FIOLY_ETC_DIR/fioly.env.tmp.XXXXXXXX")
  {
    echo "# Migrated from Docker instance: ${vivian_home} ($(date -u +%Y-%m-%dT%H:%M:%SZ))"
    echo "NODE_ENV=production"
    echo "VALUE_BRAND_PRODUCT=${VALUE_BRAND_PRODUCT:-vivian}"
  } > "$tmp_env"

  local saw_new_api_url=0 model_gateway=''
  model_gateway=$(env_field "$d_cur/app.env" MODEL_GATEWAY)

  local src_file line key val
  for src_file in "$d_cur/instance.env" "$d_cur/app.env"; do
    while IFS= read -r line || [[ -n $line ]]; do
      line=${line%$'\r'}
      [[ -z $line || $line == '#'* ]] && continue
      [[ $line == *=* ]] || continue
      key=${line%%=*}
      val=${line#*=}
      case $key in
        APP_PORT|WS_PORT|CENTRIFUGO_*|NODE_ENV|HOST|PORT|DATA_DIR|WEB_DIST_DIR|PI_WORKER_PATH|PATH|AUTH_BOOTSTRAP_FILE|VALUE_BRAND_PRODUCT)
          continue ;;
        NEW_API_URL)
          saw_new_api_url=1
          if [[ -n ${FIOLY_NEW_API_URL:-} ]]; then
            val=$FIOLY_NEW_API_URL
          elif [[ $val == 'http://new-api:3000' || $val == 'http://new-api:3000/' || ( -z $val && $model_gateway == new-api ) ]]; then
            val='http://127.0.0.1:4392'
            warn "Set NEW_API_URL=http://127.0.0.1:4392 for host-native new-api access (ensure new-api publishes 127.0.0.1:4392:3000)."
          fi
          ;;
      esac
      printf '%s=%s\n' "$key" "$val" >> "$tmp_env"
    done < "$src_file"
  done

  if (( saw_new_api_url == 0 )); then
    if [[ -n ${FIOLY_NEW_API_URL:-} ]]; then
      printf 'NEW_API_URL=%s\n' "$FIOLY_NEW_API_URL" >> "$tmp_env"
    elif [[ $model_gateway == new-api ]]; then
      printf 'NEW_API_URL=http://127.0.0.1:4392\n' >> "$tmp_env"
      warn "MODEL_GATEWAY=new-api detected; set NEW_API_URL=http://127.0.0.1:4392 (override with FIOLY_NEW_API_URL if needed)."
    fi
  fi

  cat >> "$tmp_env" <<EOF
HOST=127.0.0.1
PORT=${app_port}
DATA_DIR=${FIOLY_DATA_DIR}
WEB_DIST_DIR=${FIOLY_ROOT}/current/web
PI_WORKER_PATH=${FIOLY_ROOT}/current/pi-worker.min.mjs
PATH=${FIOLY_ROOT}/runtime/bin:/usr/local/bin:/usr/bin:/bin
EOF
  chmod 600 -- "$tmp_env"
  mv -f -- "$tmp_env" "$FIOLY_ETC_DIR/fioly.env"

  # 5. Run idempotent schema verification, fix ownership, install & start native service.
  bootstrap_database "$FIOLY_ROOT/current"
  install_systemd_unit
  service_restart
  wait_for_healthy || die "Native service failed health check after migration. Safety backup is intact at: $safety_dir"

  # 6. Verify migrated SQLite row counts (read-only).
  local counts=''
  if command -v sqlite3 >/dev/null 2>&1; then
    counts=$(sqlite3 -readonly "$FIOLY_DATA_DIR/app.sqlite" \
      "SELECT 'users=' || (SELECT count(*) FROM auth_user) || ' rooms=' || (SELECT count(*) FROM chat_rooms) || ' messages=' || (SELECT count(*) FROM chat_messages);" 2>/dev/null || true)
  elif [[ -x "$FIOLY_ROOT/runtime/bin/node" ]]; then
    counts=$("$FIOLY_ROOT/runtime/bin/node" --input-type=module -e '
      import { DatabaseSync } from "node:sqlite"
      const db = new DatabaseSync(process.argv[1], { readOnly: true })
      const users = db.prepare("SELECT count(*) AS n FROM auth_user").get().n
      const rooms = db.prepare("SELECT count(*) AS n FROM chat_rooms").get().n
      const msgs = db.prepare("SELECT count(*) AS n FROM chat_messages").get().n
      console.log(`users=${users} rooms=${rooms} messages=${msgs}`)
    ' "$FIOLY_DATA_DIR/app.sqlite" 2>/dev/null || true)
  fi

  log "Migration complete! Native Fioly is healthy on 127.0.0.1:${app_port} (${counts:-row check skipped})."
  log "Safety backup retained at: $safety_dir"
  log "Tip: prevent old Docker app auto-start on reboot with: docker update --restart=no ${project}-app-1"
}

# --- Dispatch ---
case $ACTION in
  install) cmd_install "${REST_ARGS[@]}" ;;
  update) cmd_update "${REST_ARGS[@]}" ;;
  status) cmd_status "${REST_ARGS[@]}" ;;
  backup) cmd_backup "${REST_ARGS[@]}" ;;
  rollback) cmd_rollback "${REST_ARGS[@]}" ;;
  logs) cmd_logs "${REST_ARGS[@]}" ;;
  start) cmd_start "${REST_ARGS[@]}" ;;
  stop) cmd_stop "${REST_ARGS[@]}" ;;
  restart) cmd_restart "${REST_ARGS[@]}" ;;
  migrate-from-docker) cmd_migrate_from_docker "${REST_ARGS[@]}" ;;
  *) die "Unknown command: $ACTION. Run 'fioly help' for usage." ;;
esac
