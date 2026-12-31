#!/usr/bin/env bash
set -euo pipefail
umask 077

die() { echo "Fioly: $*" >&2; exit 1; }
usage='bash deploy/vivian.sh install [version] | update [version] | status | backup | rollback [backup-directory] | sync-models [default-model]'
action=${1:-help}
argument=${2:-}
case $action in
  install|update|rollback|sync-models) (( $# <= 2 )) || die "$usage" ;;
  status|backup) (( $# == 1 )) || die "$usage" ;;
  help|-h|--help) echo "$usage"; exit ;;
  *) die "$usage" ;;
esac

deploy=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
state=${VIVIAN_HOME:-$HOME/.local/share/vivian}
missing=()
for tool in docker openssl flock sha256sum cmp; do
  command -v "$tool" >/dev/null || missing+=("$tool")
done
(( ${#missing[@]} == 0 )) || die "Install missing commands: ${missing[*]}. See docs/self-hosting.md."
compose_version=$(docker compose version --short 2>/dev/null) || die 'Install the Docker Compose plugin (2.30+).'
printf '%s\n' 2.30.0 "${compose_version#v}" | sort -VC || die 'Upgrade Docker Compose to 2.30 or newer.'
docker info --format '{{.ServerVersion}}' >/dev/null 2>&1 || die 'Check Docker engine access with docker info.'
mkdir -p -- "$state" && [[ -w $state ]] || die 'Set VIVIAN_HOME to a writable instance directory.'
state=$(cd -- "$state" && pwd -P)
exec 9>"$state/.lock"
flock -n 9 || die 'Another operation holds the instance lock.'
if [[ ! -s $state/project ]]; then
  [[ $action == install || $action == rollback ]] || die 'Install this instance first.'
  openssl rand -hex 10 > "$state/project"
fi
project=vivian-$(<"$state/project")
[[ $project =~ ^vivian-[a-f0-9]{20}$ ]] || die 'Invalid project identifier.'
mkdir -p "$state/releases" "$state/backups"
current=$state/current
registry=ghcr.io/caizongyuan/value-brand

# Shell values normally take precedence over --env-file, including variables
# left over from a development checkout. Only use the saved instance settings.
unset APP_IMAGE APP_PORT WS_PORT VOLUME_ID COMPOSE_PROFILES COMPOSE_ENV_FILES
unset BETTER_AUTH_URL BETTER_AUTH_SECRET CENTRIFUGO_TOKEN_SECRET CENTRIFUGO_API_KEY
unset NEW_API_SESSION_SECRET NEW_API_ENCRYPTION_KEY

field() { sed -n "s/^$2=//p" "$1" | tail -n 1 | tr -d '\r'; }

# Releases predating REALTIME embed the realtime service in compose.yaml.
release_files() {
  local -n result=$2
  result=(release.env instance.env app.env compose.yaml)
  case $(field "$1/release.env" REALTIME) in
    '') result+=(centrifugo.json) ;;
    centrifugo) result+=(centrifugo.json compose.centrifugo.yaml) ;;
    sse) ;;
    *) die 'Unknown notification configuration.' ;;
  esac
}

ws_origins() {
  local trusted=() origin ip_origins=''
  # Share only explicit HTTPS IP origins with Centrifugo. Keep app.env in raw mode.
  IFS=, read -ra trusted <<< "$(field "$1/app.env" TRUSTED_ORIGINS)"
  for origin in "${trusted[@]}"; do
    if [[ $origin =~ ^[[:space:]]*(https://(([0-9]{1,3}\.){3}[0-9]{1,3}|\[[a-f0-9:]+\])(:[0-9]{1,5})?)[[:space:]]*$ ]]; then
      ip_origins+="${ip_origins:+ }${BASH_REMATCH[1]%:443}"
    fi
  done
  echo "$ip_origins"
}

compose() {
  local dir=$1 options=() mode ip_origins=''
  shift
  mode=$(field "$dir/release.env" REALTIME)
  if grep -qx 'MODEL_GATEWAY=new-api' "$dir/app.env"; then options+=(--profile model-gateway); fi
  if [[ $mode != sse ]]; then
    if [[ $mode == centrifugo ]]; then options+=(-f "$dir/compose.centrifugo.yaml"); fi
    ip_origins=$(ws_origins "$dir")
    if [[ -n $ip_origins ]]; then options+=(-f "$deploy/compose.direct.yaml"); fi
  fi
  VIVIAN_WS_IP_ORIGINS="$ip_origins" docker compose -p "$project" -f "$dir/compose.yaml" "${options[@]}" \
    --env-file "$dir/instance.env" --env-file "$dir/release.env" --env-file "$dir/volume.env" "$@"
}

start() {
  compose "$1" up -d --wait --wait-timeout 120 --pull never --remove-orphans ||
    die 'Startup failed. Run bash deploy/vivian.sh status, fix the reported service and retry.'
  compose "$1" exec -T app node --input-type=module -e '
    const response = await fetch("http://127.0.0.1:4310/api/server-info", { signal: AbortSignal.timeout(5000) })
    const info = await response.json()
    if (!response.ok || !info.id || (process.argv[1] === "sse" && info.capabilities?.realtimeSse !== true)) process.exit(1)
  ' "$(field "$1/release.env" REALTIME)" 2>/dev/null ||
    die 'Server capability check failed. Run bash deploy/vivian.sh status and check /api/server-info.'
}
stop() { compose "$1" --profile model-gateway down; }
ensure_images() {
  local images image
  images=$(compose "$1" config --images)
  while IFS= read -r image; do
    # Compose may attempt a network pull for an already imported digest.
    if [[ $image != *@sha256:* ]] || ! docker image inspect "$image" >/dev/null 2>&1; then
      compose "$1" pull --policy missing || die 'Image pull failed. Check registry access and free disk space, then retry.'
      return
    fi
  done <<< "$images"
}

config_error() {
  echo "Fioly: $*" >&2
  if [[ $action == rollback ]]; then
    echo 'Check the backup directory and retry with bash deploy/vivian.sh rollback /path/to/backup.' >&2
  elif edited; then
    printf 'To restore the last applied settings: cp -- %q %q && VIVIAN_HOME=%q bash deploy/vivian.sh install\n' \
      "$current/.applied.env" "$current/app.env" "$state" >&2
  fi
  exit 1
}

check_config() {
  local file=$1 key missing=()
  [[ -f $file && -r $file ]] || config_error 'Provide a readable VIVIAN_CONFIG on first install or restore current/app.env from backup.'
  if [[ $(field "$file" FILE_STORAGE) == s3 ]]; then
    for key in S3_ENDPOINT S3_BUCKET S3_REGION S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY; do
      [[ $(field "$file" "$key") =~ [^[:space:]] ]] || missing+=("$key")
    done
    (( ${#missing[@]} == 0 )) || config_error "Set ${missing[*]} in app.env or use FILE_STORAGE=local, then retry."
  fi
}

probe() {
  local dir=$1 image detected
  image=$(field "$dir/release.env" APP_IMAGE)
  # Never print parser errors, which can contain raw config values. Use the
  # candidate's own startup checks on an empty database, with workers disabled.
  detected=$(docker run --rm --pull never --network none --env-file "$dir/app.env" --env-file "$dir/instance.env" \
    -e NODE_ENV=production "$image" node --import tsx --input-type=module -e "$(<"$deploy/bootstrap.mjs")" probe 2>/dev/null) ||
    config_error 'Image preflight failed. Check app.env (FILE_STORAGE, S3 endpoint and bucket, model settings, TRUSTED_ORIGINS), instance.env and Docker disk space, then retry.'
  [[ $detected == sse || $detected == centrifugo ]] || die 'Cannot read image capabilities. Verify the server image and retry.'
  if [[ $realtime == sse && $detected != sse ]]; then
    if [[ $action == rollback ]]; then config_error 'The backup selects SSE but its image lacks SSE.'; fi
    die "This image lacks SSE. Choose an SSE image or run VIVIAN_REALTIME=centrifugo bash deploy/vivian.sh $requested_action $argument"
  fi
  realtime=${realtime:-$detected}
}

check_port() {
  local port=$1 setting=$2 service=$3 image=$4
  [[ $port =~ ^[0-9]{1,5}$ && 10#$port -le 65535 ]] || die "Set $setting to a valid TCP port (1-65535)."
  (( 10#$port )) || return 0  # Docker assigns ephemeral ports for rehearsals.
  local bindings
  bindings=$(docker ps --format '{{.Label "com.docker.compose.project"}}/{{.Label "com.docker.compose.service"}} {{.Ports}}')
  if grep "^$project/$service " <<< "$bindings" | grep -Fq "127.0.0.1:$port->"; then return 0; fi
  # Check on the Docker host, including listeners outside Docker.
  if grep -Eq "(127\.0\.0\.1|0\.0\.0\.0|\[::\]):$port->" <<< "$bindings" ||
    ! docker run --pull never --rm -p "127.0.0.1:$port:4310" --entrypoint /bin/true "$image" >/dev/null 2>&1; then
    die "Cannot bind 127.0.0.1:$port. Free this port or change $setting before installation, then retry."
  fi
}

preflight() {
  local dir=$1 image app_port ws_port
  compose "$dir" config -q 2>/dev/null || config_error 'Check app.env, instance.env, release.env and the Compose files. Restore missing keys from a trusted backup.'
  ensure_images "$dir"
  if [[ $action != install || $dir == "$current" ]]; then probe "$dir"; fi
  image=$(field "$dir/release.env" APP_IMAGE)
  app_port=$(field "$dir/instance.env" APP_PORT)
  check_port "$app_port" VIVIAN_APP_PORT app "$image"
  if [[ $realtime == centrifugo ]]; then
    ws_port=$(field "$dir/instance.env" WS_PORT)
    [[ $app_port == 0 || $app_port != "$ws_port" ]] || die 'Choose different VIVIAN_APP_PORT and VIVIAN_WS_PORT values.'
    check_port "$ws_port" VIVIAN_WS_PORT realtime "$image"
  fi
}

edited() { [[ -f $current/.applied.env ]] && ! cmp -s "$current/.applied.env" "$current/app.env"; }

reapply_or_switch() {
  # Apply edits on new volumes. Keep any local Compose customizations unless
  # switching transports, which requires rebuilding the service layout.
  if [[ $realtime != "$installed_realtime" ]]; then
    action=update
    release=$(sed '/^REALTIME=/d' "$current/release.env")
    return
  fi
  if edited; then
    action=update
    source_dir=$current
    return
  fi
  preflight "$current"
  start "$current"
  if ! grep -qx 'MODEL_GATEWAY=new-api' "$current/app.env"; then
    compose "$current" --profile model-gateway rm -sf new-api
  fi
  if [[ ! -f $current/.applied.env ]]; then cp "$current/app.env" "$current/.applied.env"; fi
  exit 0
}

secrets() {
  local key
  for key in "$@"; do
    printf '%s=' "$key"
    openssl rand -hex 32
  done
}

initialize() {
  local url=${VIVIAN_URL:-} app_port=${VIVIAN_APP_PORT:-4310}
  [[ -n $url ]] || read -rp 'Public HTTPS origin (https://vivian.example.com): ' url || die 'Set VIVIAN_URL to the public HTTPS origin.'
  url=${url%/}
  [[ $url =~ ^https://[a-zA-Z0-9][a-zA-Z0-9.-]*(:[0-9]{1,5})?$ ]] || die 'Expected an HTTPS origin.'
  [[ $app_port =~ ^[0-9]{1,5}$ && 10#$app_port -le 65535 ]] || die 'Set VIVIAN_APP_PORT to a valid TCP port (1-65535).'
  {
    echo "BETTER_AUTH_URL=$url"
    echo "APP_PORT=$app_port"
    secrets BETTER_AUTH_SECRET NEW_API_SESSION_SECRET NEW_API_ENCRYPTION_KEY
  } > "$next/instance.env"
  cp "${VIVIAN_CONFIG:-$deploy/app.env.example}" "$next/app.env"
  chmod 600 "$next/app.env"
}

configure_realtime() {
  if [[ $realtime == sse ]]; then
    if [[ $installed_realtime == centrifugo ]]; then
      sed -i -E '/^(WS_PORT|CENTRIFUGO_TOKEN_SECRET|CENTRIFUGO_API_KEY)=/d' "$next/instance.env"
    fi
    return
  fi
  cp "$deploy/compose.centrifugo.yaml" "$next/"
  if [[ $installed_realtime == centrifugo ]]; then
    cp "$current/centrifugo.json" "$next/"
  else
    local ws_port=${VIVIAN_WS_PORT:-8000}
    [[ $ws_port =~ ^[0-9]{1,5}$ && 10#$ws_port -le 65535 ]] || die 'Set VIVIAN_WS_PORT to a valid TCP port (1-65535).'
    {
      echo "WS_PORT=$ws_port"
      secrets CENTRIFUGO_TOKEN_SECRET CENTRIFUGO_API_KEY
    } >> "$next/instance.env"
    cp "$deploy/../infra/centrifugo/config.json" "$next/centrifugo.json"
  fi
}

bootstrap() {
  local email=${VIVIAN_ADMIN_EMAIL:-} password
  [[ -n $email ]] || read -rp 'Administrator email: ' email || die 'Set VIVIAN_ADMIN_EMAIL to the administrator email.'
  if [[ -n ${VIVIAN_ADMIN_PASSWORD_FILE:-} ]]; then
    password=$(<"$VIVIAN_ADMIN_PASSWORD_FILE")
  else
    read -rsp 'Administrator password (12-128 characters): ' password || die 'Set VIVIAN_ADMIN_PASSWORD_FILE to a readable password file.'
    echo
  fi
  [[ $email != *$'\n'* && $password != *$'\n'* && $password != *$'\r'* ]] || die 'Expected one line per credential.'
  printf '%s\n%s\n' "$email" "$password" | compose "$next" run --rm --no-deps --pull never -T app \
    node --import tsx --input-type=module -e "$(<"$deploy/bootstrap.mjs")" 2>/dev/null ||
    die 'Administrator setup failed. Check the email, 12-128 character password and data volume permissions, then rerun bash deploy/vivian.sh install.'
}

resolve_release() {
  local channel=$1 tag=${argument:-$1} digest image version old_version
  [[ $channel == stable || $channel == beta ]] || die 'Choose stable or beta.'
  local semver='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-beta(\.(0|[1-9][0-9]*))?)?$'
  [[ -z $argument || $argument =~ $semver ]] || die "$usage"
  echo "Resolving $registry:$tag ($channel)"
  if [[ ${VIVIAN_PRELOADED:-0} == 1 ]]; then
    # Resolve the registry tag independently of local tags. The version label is checked below.
    digest=$(docker buildx imagetools inspect "$registry:$tag" --format '{{.Manifest.Digest}}') || die 'Check Docker Buildx and GHCR access, then retry.'
  else
    digest=$(docker pull --platform linux/amd64 "$registry:$tag" | sed -n 's/^Digest: //p') ||
      die "Check GHCR access and disk space with docker pull --platform linux/amd64 $registry:$tag, then retry."
  fi
  [[ $digest =~ ^sha256:[a-f0-9]{64}$ ]] || die 'Missing image digest.'
  image=$registry@$digest
  version=$(docker image inspect -f '{{.Os}}/{{.Architecture}} v{{index .Config.Labels "org.opencontainers.image.version"}}' "$image") ||
    die "Import the matching image and verify with docker image inspect $image."
  [[ $version == 'linux/amd64 '* ]] || die 'Expected a Linux amd64 image.'
  version=${version#* }
  [[ $version =~ $semver && ( -z $argument || $version == "$argument" ) ]] || die 'Tag and image version differ.'
  if [[ $version == *-beta || $version == *-beta.* ]]; then
    [[ $channel == beta ]] || die 'Stable cannot install beta versions.'
  else
    [[ $channel == stable ]] || die 'Expected a beta image.'
  fi
  if [[ -d $current ]]; then
    old_version=$(field "$current/release.env" VERSION)
    if [[ $old_version == "$version" ]]; then
      [[ $image == "$(field "$current/release.env" APP_IMAGE)" ]] || die 'The same version has a different digest.'
      echo "$version is already installed."
      reapply_or_switch
      return
    fi
    # GNU version sort puts a bare release before its beta. Promote that pair explicitly.
    if [[ $old_version != "$version-beta" && $old_version != "$version-beta."* ]]; then
      printf '%s\n' "$old_version" "$version" | sort -VC || die 'Use rollback with a matching backup to downgrade.'
    fi
  fi
  printf -v release 'CHANNEL=%s\nVERSION=%s\nAPP_IMAGE=%s' "$channel" "$version" "$image"
}

volume_id() {
  local id
  id=$(field "$1/volume.env" VOLUME_ID)
  [[ $id =~ ^vivian-[a-f0-9]{20}-[a-f0-9]{16}$ && $id == "$project-"* ]] || die 'Invalid volume identifier.'
  echo "$id"
}

volumes() {
  local dir=$1 mode=$2 id image
  shift 2
  id=$(volume_id "$dir")
  image=$(field "$dir/release.env" APP_IMAGE)
  docker volume inspect "$id-app" "$id-gateway" </dev/null >/dev/null
  docker run --pull never --rm -i --network none --user 0:0 \
    -v "$id-app:/snapshot/app:$mode" -v "$id-gateway:/snapshot/gateway:$mode" \
    --entrypoint sh "$image" -ec 'cd /snapshot; "$@"; test -s app/app.sqlite' sh "$@"
}

verify_backup() {
  local files
  release_files "$1" files
  (cd -- "$1" && sha256sum "${files[@]}" data.tar | cmp - SHA256SUMS) || die 'Incomplete or damaged backup. Use bash deploy/vivian.sh rollback /path/to/intact-backup.'
}

snapshot() {
  local files file
  release_files "$current" files
  backup=$(mktemp -d "$state/backups/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX")
  for file in "${files[@]}"; do cp "$current/$file" "$backup/"; done
  volumes "$current" ro tar -cpf - app gateway </dev/null > "$backup/data.tar"
  (cd "$backup" && sha256sum "${files[@]}" data.tar > SHA256SUMS)
  verify_backup "$backup"
  echo "Backup: $backup"
}

discard() {
  local id
  id=$(volume_id "$1")
  docker volume rm "$id-app" "$id-gateway" >/dev/null || echo "Check unused volumes for $id" >&2
}

# 'current' changes only after --wait succeeds. Until then its volumes have
# never been mounted writable by the candidate, even after a failed migration.
recover() {
  trap - EXIT
  local pending
  pending=$(<"$state/pending")
  [[ $pending == backup || $pending =~ ^[a-f0-9]{16}$ ]] || die 'Invalid pending operation.'
  local failed=$state/releases/$pending
  echo 'Recovering interrupted operation...' >&2
  if [[ $pending != backup && ! $failed -ef $current ]]; then
    stop "$failed"
    discard "$failed"
  fi
  if [[ -d $current ]]; then
    start "$current"
    echo 'Restored the active release and its data. Verify with bash deploy/vivian.sh status.' >&2
  fi
  rm -f "$state/pending"
}

begin() {
  # The candidate already has the edits. Snapshot and restart the last working
  # configuration if anything fails after this point.
  if edited; then
    cp "$current/.applied.env" "$current/.restore.env"
    mv "$current/.restore.env" "$current/app.env"
  fi
  # Moving the channel tag can leave the previous digest without a tag.
  # Ensure it is locally available for snapshotting and recovery before stopping.
  if [[ -d $current ]]; then ensure_images "$current"; fi
  echo "$1" > "$state/pending.tmp"
  mv "$state/pending.tmp" "$state/pending"
  trap recover EXIT
  trap 'exit 1' INT TERM HUP
  if [[ -d $current ]]; then
    stop "$current"
    snapshot
  fi
}

sync_models() {
  local catalog candidate
  [[ -d $current ]] || die 'Install this instance first.'
  if edited; then die 'Apply app.env first with bash deploy/vivian.sh install.'; fi
  grep -qx 'MODEL_GATEWAY=new-api' "$current/app.env" || die 'Enable New API before synchronizing models.'
  catalog=$(compose "$current" exec -T app node --import tsx --input-type=module - "$argument" < "$deploy/new-api-models.mjs")
  [[ -n $catalog ]] || return 0
  [[ $catalog == "$(grep -E '^(MODEL_ID|MODEL_CATALOG)=' "$current/app.env")" ]] && return 0
  candidate=$(mktemp "$current/.catalog.XXXXXXXX")
  sed -E '/^(MODEL_ID|MODEL_CATALOG)=/d' "$current/app.env" > "$candidate"
  printf '%s\n' "$catalog" >> "$candidate"
  cp "$current/app.env" "$current/.previous-models"
  mv "$candidate" "$current/app.env"
  if ! compose "$current" up -d --no-deps --pull never --wait --wait-timeout 120 app; then
    mv "$current/.previous-models" "$current/app.env"
    compose "$current" up -d --no-deps --pull never --wait --wait-timeout 120 app
    die 'Model sync failed. Restored the previous catalog.'
  fi
  cp "$current/app.env" "$current/.applied.env"
  rm -f "$current/.previous-models"
}

if [[ $action == status ]]; then
  echo "Project: $project ($state)"
  if [[ -f $state/pending ]]; then echo 'Interrupted operation. Run bash deploy/vivian.sh install to recover.'; fi
  [[ -d $current ]] || die 'No active version.'
  grep -E '^(CHANNEL=(stable|beta)|VERSION=v[0-9.beta-]+|APP_IMAGE=ghcr.io/caizongyuan/value-brand@sha256:[a-f0-9]{64})$' "$current/release.env"
  echo "REALTIME=$(field "$current/release.env" REALTIME | grep -Ex 'sse|centrifugo' || echo centrifugo)"
  if edited; then echo 'Unapplied app.env edits. Check the file and run bash deploy/vivian.sh install.'; fi
  docker ps -a --filter "label=com.docker.compose.project=$project" --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
  exit
fi
if [[ -f $state/pending ]]; then recover; fi
if [[ $action == sync-models ]]; then
  sync_models
  exit
fi
installed_realtime=''
if [[ -d $current ]]; then
  installed_realtime=$(field "$current/release.env" REALTIME)
  installed_realtime=${installed_realtime:-centrifugo}
fi
requested_action=$action
source_dir=''
realtime=$installed_realtime
if [[ $action == install || $action == update ]]; then
  realtime=${VIVIAN_REALTIME:-$installed_realtime}
  [[ -z $realtime || $realtime == sse || $realtime == centrifugo ]] || die 'Choose VIVIAN_REALTIME=sse or centrifugo.'
fi
if [[ -d $current && $action != rollback ]]; then
  check_config "$current/app.env"
  [[ -s $current/instance.env ]] || config_error 'Restore current/instance.env with the original instance keys from a trusted backup.'
fi

case $action in
  backup)
    [[ -d $current ]] || die 'Install this instance first.'
    if edited; then config_error 'Apply app.env with bash deploy/vivian.sh install before backup.'; fi
    preflight "$current"
    begin backup
    start "$current"
    rm "$state/pending"
    trap - EXIT
    exit ;;
  install)
    if [[ -d $current ]]; then
      [[ -z $argument || $argument == "$(field "$current/release.env" VERSION)" ]] || die 'Use update to change versions.'
      reapply_or_switch
    else
      check_config "${VIVIAN_CONFIG:-$deploy/app.env.example}"
      [[ -z ${VIVIAN_ADMIN_PASSWORD_FILE:-} || ( -f $VIVIAN_ADMIN_PASSWORD_FILE && -r $VIVIAN_ADMIN_PASSWORD_FILE && -s $VIVIAN_ADMIN_PASSWORD_FILE ) ]] ||
        die 'Point VIVIAN_ADMIN_PASSWORD_FILE at a readable, nonempty password file.'
      channel=stable
      if [[ $argument == *-beta || $argument == *-beta.* ]]; then channel=beta; fi
      resolve_release "${VIVIAN_CHANNEL:-$channel}"
    fi ;;
  update)
    [[ -d $current ]] || die 'Install this instance first.'
    channel=stable
    if [[ $argument == *-beta* && $(field "$current/release.env" CHANNEL) == beta ]]; then channel=beta; fi
    resolve_release "$channel" ;;
  rollback)
    if [[ -z $argument ]]; then
      [[ -s $current/previous ]] || die 'Specify a backup directory.'
      argument=$state/backups/$(<"$current/previous")
    fi
    verify_backup "$argument"
    check_config "$argument/app.env"
    source_dir=$argument
    realtime=$(field "$argument/release.env" REALTIME)
    realtime=${realtime:-centrifugo} ;;
esac
generation=$(openssl rand -hex 8)
next=$state/releases/$generation
mkdir "$next"
# Remove unused copies of credentials when preflight rejects a candidate.
trap 'rm -f -- "$next"/* && rmdir -- "$next"' EXIT
echo "VOLUME_ID=$project-$generation" > "$next/volume.env"
if [[ -n $source_dir ]]; then
  release_files "$source_dir" files
  for file in "${files[@]}"; do cp "$source_dir/$file" "$next/"; done
else
  printf '%s\n' "$release" > "$next/release.env"
  if [[ $action == install ]]; then
    initialize
    probe "$next"
  else
    cp "$current/instance.env" "$current/app.env" "$next/"
  fi
  echo "REALTIME=$realtime" >> "$next/release.env"
  cp "$deploy/compose.yaml" "$next/"
  configure_realtime
fi
if [[ -f $next/centrifugo.json ]]; then chmod 644 "$next/centrifugo.json"; fi
preflight "$next"
trap - EXIT
cp "$next/app.env" "$next/.applied.env"
begin "$generation"
previous=''
if [[ -d $current ]]; then
  previous=$(readlink -f "$current")
  basename "$backup" > "$next/previous"
fi
docker volume create "$project-$generation-app" >/dev/null
docker volume create "$project-$generation-gateway" >/dev/null
case $action in
  install) bootstrap ;;
  update) volumes "$next" rw tar -xpf - < "$backup/data.tar" ;;
  rollback) volumes "$next" rw tar -xpf - < "$argument/data.tar" ;;
esac
start "$next"
ln -s "releases/$generation" "$state/current.tmp-$generation"
mv -Tf "$state/current.tmp-$generation" "$current"
rm "$state/pending"
trap - EXIT
if [[ -n $previous ]]; then discard "$previous"; fi
echo "Ready: $(field "$next/instance.env" BETTER_AUTH_URL) ($(field "$next/release.env" VERSION))"
echo "REALTIME=$realtime"
if [[ $realtime == centrifugo ]]; then
  echo "Proxy /connection/websocket to $(compose "$next" port realtime 8000) (see deploy/Caddyfile)."
fi
