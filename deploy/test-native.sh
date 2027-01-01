#!/usr/bin/env bash
# Offline CI rehearsal for the native Linux musl tarball and deploy/fioly.sh CLI.
# Usage: bash deploy/test-native.sh <path/to/fioly-server-vX.Y.Z-linux-amd64.tar.gz>
set -euo pipefail
umask 077

die() { echo "test-native: FAIL: $*" >&2; exit 1; }
step() { echo "test-native: ==> $*"; }

tarball_arg=${1:?Usage: bash deploy/test-native.sh <fioly-server-vX.Y.Z-linux-amd64.tar.gz>}
[[ -f $tarball_arg ]] || die "Tarball not found: $tarball_arg"
tarball=$(cd -- "$(dirname -- "$tarball_arg")" && pwd -P)/$(basename -- "$tarball_arg")
sha_file="${tarball}.sha256"
[[ -f $sha_file ]] || die "Checksum file not found: $sha_file"

deploy_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)

step "Checking shell syntax and tarball SHA-256"
bash -n "$deploy_dir/fioly.sh"
bash -n "$deploy_dir/test-native.sh"
(cd -- "$(dirname -- "$tarball")" && sha256sum --check --strict "$(basename -- "$sha_file")")

tmp=$(mktemp -d "${TMPDIR:-/tmp}/fioly-native-test.XXXXXXXX")
sandbox="$tmp/sandbox"
cleanup() {
  if [[ -x "$sandbox/bin/fioly" ]]; then
    FIOLY_NO_SYSTEMD=1 "$sandbox/bin/fioly" --root "$sandbox" stop >/dev/null 2>&1 || true
  fi
  if [[ -f "$sandbox/data/fioly.pid" ]]; then
    local pid
    pid=$(tr -d '\r\n' < "$sandbox/data/fioly.pid" || true)
    if [[ $pid =~ ^[0-9]+$ ]]; then
      kill -TERM "$pid" 2>/dev/null || true
      sleep 0.3
      kill -KILL "$pid" 2>/dev/null || true
    fi
  fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT

step "Extracting tarball and verifying static musl binary + layout"
inspect="$tmp/inspect"
mkdir -p -- "$inspect"
tar -xzf "$tarball" -C "$inspect"

for f in value-brand-control web/index.html web/fioly-sandbox.html pi-worker.min.mjs package.json products/vivian.json products/blank.json fioly.sh; do
  [[ -e "$inspect/$f" ]] || die "Tarball missing expected file: $f"
done
bash -n "$inspect/fioly.sh"

ldd_out=$(ldd "$inspect/value-brand-control" 2>&1 || true)
echo "ldd output: $ldd_out"
grep -Eqi 'not a dynamic executable|statically linked|static-pie linked' <<< "$ldd_out" ||
  die "Expected static musl binary, got ldd output: $ldd_out"

ver_out=$("$inspect/value-brand-control" --version 2>&1 || true)
echo "binary --version: $ver_out"
grep -q 'value-brand-control' <<< "$ver_out" || die "Unexpected --version output: $ver_out"

orig_ver=$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version)' "$inspect/package.json")
[[ $orig_ver =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "Invalid package.json version: $orig_ver"
IFS=. read -r v_maj v_min v_pat <<< "$orig_ver"
next_ver="${v_maj}.${v_min}.$((v_pat + 1))"
broken_ver="${v_maj}.${v_min}.$((v_pat + 2))"

# Pick an available loopback port.
port=$(node -e '
  const net = require("node:net");
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });
')
origin="https://fioly.example.test"
password=$(openssl rand -hex 24)
printf '%s\n' "$password" > "$tmp/password"
chmod 600 "$tmp/password"

run_fioly() {
  local cli="$inspect/fioly.sh"
  if [[ -x "$sandbox/bin/fioly" ]]; then
    cli="$sandbox/bin/fioly"
  fi
  FIOLY_NO_SYSTEMD=1 \
  FIOLY_SKIP_NODE=1 \
  FIOLY_URL="$origin" \
  FIOLY_PORT="$port" \
  FIOLY_ADMIN_EMAIL="owner@example.test" \
  FIOLY_ADMIN_PASSWORD_FILE="$tmp/password" \
  bash "$cli" --root "$sandbox" "$@"
}

step "Verifying SHA-256 tamper rejection on install"
cp "$tarball" "$tmp/tampered.tar.gz"
cp "$sha_file" "$tmp/tampered.tar.gz.sha256"
printf 'corrupt' >> "$tmp/tampered.tar.gz"
if run_fioly install --from-archive "$tmp/tampered.tar.gz" >"$tmp/tamper.err" 2>&1; then
  die "Tampered archive unexpectedly succeeded!"
fi
grep -qi 'SHA-256' "$tmp/tamper.err" || die "Expected SHA-256 error on tampered archive"

step "Testing fioly install --from-archive (zero-Node bootstrap + live startup)"
run_fioly install --from-archive "$tarball"

[[ -x "$sandbox/bin/fioly" ]] || die "CLI was not installed to $sandbox/bin/fioly"
[[ $(stat -c '%a' "$sandbox/etc/fioly.env") == 600 ]] || die "fioly.env does not have mode 600"
[[ ! -e "$sandbox/runtime/bin/node" ]] || die "Expected FIOLY_SKIP_NODE=1 to skip Node installation"
PORT="$port" "$sandbox/current/value-brand-control" --healthcheck || die "--healthcheck failed"

step "Verifying /api/health, /api/ready, /api/server-info, /fioly-sandbox.html S2 CSP, login & messaging"
state_json="$tmp/state.json"
node --input-type=module - "$port" "$origin" "$orig_ver" "$password" "$state_json" <<'EOF'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'

const [, , port, origin, expectedVer, password, statePath] = process.argv
const base = `http://127.0.0.1:${port}`

const health = await fetch(`${base}/api/health`)
assert.equal(health.status, 200, '/api/health status')
assert.equal((await health.json()).ok, true, '/api/health ok')

const ready = await fetch(`${base}/api/ready`)
assert.equal(ready.status, 200, '/api/ready status')
assert.equal((await ready.json()).ok, true, '/api/ready ok')

const infoResp = await fetch(`${base}/api/server-info`, { headers: { origin } })
assert.equal(infoResp.status, 200, '/api/server-info status')
const info = await infoResp.json()
assert.equal(info.development, false)
assert.equal(info.serverVersion, expectedVer)
assert.equal(info.capabilities?.realtimeSse, true)
assert.ok(typeof info.id === 'string' && info.id.length > 0)

const indexResp = await fetch(`${base}/`)
assert.equal(indexResp.status, 200, 'SPA index status')
assert.match(indexResp.headers.get('content-type') || '', /text\/html/i)

const sandboxResp = await fetch(`${base}/fioly-sandbox.html`)
assert.equal(sandboxResp.status, 200, '/fioly-sandbox.html status')
assert.equal(
  sandboxResp.headers.get('content-security-policy'),
  "sandbox allow-scripts; frame-ancestors 'self'",
  'S2 sandbox CSP',
)
assert.equal(sandboxResp.headers.get('x-frame-options'), 'SAMEORIGIN')
assert.equal(sandboxResp.headers.get('cross-origin-resource-policy'), 'same-origin')
assert.equal(sandboxResp.headers.get('cache-control'), 'no-store')

const headers = { origin, 'content-type': 'application/json' }
const loginResp = await fetch(`${base}/api/login`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ email: 'owner@example.test', password }),
})
assert.equal(loginResp.status, 200, '/api/login status')
const login = await loginResp.json()
assert.equal(login.user.role, 'admin')

const authHeaders = {
  origin,
  'content-type': 'application/json',
  authorization: `Bearer ${login.token}`,
  'x-expected-user': login.user.id,
}
const roomResp = await fetch(`${base}/api/conversations`, {
  method: 'POST',
  headers: authHeaders,
  body: JSON.stringify({ kind: 'main' }),
})
assert.equal(roomResp.status, 200, 'create conversation')
const room = await roomResp.json()

for (const [id, text] of [
  ['native-msg-1', 'Native rehearsal message'],
  ['native-msg-2', 'Live WAL message before backup'],
]) {
  const m = await fetch(`${base}/api/conversations/${room.id}/messages`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ text, clientMessageId: id }),
  })
  assert.equal(m.status, 200, `send ${id}`)
}

const listResp = await fetch(`${base}/api/conversations/${room.id}/messages`, { headers: authHeaders })
assert.equal(listResp.status, 200)
const msgs = await listResp.json()
assert.ok(msgs.some(m => m.text === 'Native rehearsal message'))
assert.ok(msgs.some(m => m.text === 'Live WAL message before backup'))

writeFileSync(statePath, JSON.stringify({
  instanceId: info.id,
  token: login.token,
  userId: login.user.id,
  roomId: room.id,
}), { mode: 0o600 })
EOF

step "Checking fioly status output"
status_out=$(run_fioly status)
echo "$status_out"
grep -Fq "Version:      v${orig_ver}" <<< "$status_out" || die "status missing version"
grep -Fq "Service:      fioly (active)" <<< "$status_out" || die "status missing active state"

step "Testing live online WAL backup (fioly backup) + PRAGMA integrity_check"
backup_dir=$(run_fioly backup | tail -n 1)
[[ -d $backup_dir ]] || die "Backup directory not returned: $backup_dir"
[[ -s "$backup_dir/app.sqlite" && -f "$backup_dir/fioly.env" && -f "$backup_dir/SHA256SUMS" ]] ||
  die "Backup directory missing core files: $backup_dir"
(cd -- "$backup_dir" && sha256sum --check --strict SHA256SUMS)

node --input-type=module - "$backup_dir/app.sqlite" <<'EOF'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'

const db = new DatabaseSync(process.argv[2], { readOnly: true })
const integrity = db.prepare('PRAGMA integrity_check').get()
assert.equal(Object.values(integrity)[0], 'ok', 'PRAGMA integrity_check must be ok')
const rows = db.prepare('SELECT text FROM chat_messages').all().map(r => r.text)
assert.ok(rows.includes('Native rehearsal message'), 'missing message 1 in backup')
assert.ok(rows.includes('Live WAL message before backup'), 'missing WAL message 2 in backup')
db.close()
EOF

# Helper to build synthetic candidate archives.
make_candidate_archive() {
  local ver=$1 out=$2 mode=${3:-ok}
  local stage="$tmp/cand-${ver}"
  rm -rf -- "$stage"
  cp -a "$inspect" "$stage"
  node -e '
    const fs = require("node:fs");
    const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    pkg.version = process.argv[2];
    fs.writeFileSync(process.argv[1], JSON.stringify(pkg, null, 2) + "\n");
  ' "$stage/package.json" "$ver"
  if [[ $mode == broken ]]; then
    cat > "$stage/value-brand-control" <<'STUB'
#!/usr/bin/env bash
if [[ ${1:-} == "--healthcheck" ]]; then
  exit 1
fi
if [[ -n ${DATA_DIR:-} ]]; then
  printf 'CORRUPTED_BY_FAILED_MIGRATION\n' > "$DATA_DIR/app.sqlite"
fi
exit 1
STUB
    chmod 755 "$stage/value-brand-control"
  fi
  tar -C "$stage" -czf "$out" .
  (cd -- "$(dirname -- "$out")" && sha256sum "$(basename -- "$out")" > "$(basename -- "$out").sha256")
}

step "Verifying downgrade rejection on fioly update"
downgrade_tar="$tmp/fioly-server-v0.0.1-linux-amd64.tar.gz"
make_candidate_archive "0.0.1" "$downgrade_tar" ok
if run_fioly update --from-archive "$downgrade_tar" >"$tmp/downgrade.err" 2>&1; then
  die "Downgrade unexpectedly succeeded!"
fi
grep -qi 'downgrade' "$tmp/downgrade.err" || die "Expected downgrade refusal message"

step "Testing fioly update --from-archive to v${next_ver}"
next_tar="$tmp/fioly-server-v${next_ver}-linux-amd64.tar.gz"
make_candidate_archive "$next_ver" "$next_tar" ok
run_fioly update --from-archive "$next_tar"

node --input-type=module - "$port" "$origin" "$next_ver" "$state_json" <<'EOF'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const [, , port, origin, expectedVer, statePath] = process.argv
const state = JSON.parse(readFileSync(statePath, 'utf8'))
const base = `http://127.0.0.1:${port}`

const info = await (await fetch(`${base}/api/server-info`, { headers: { origin } })).json()
assert.equal(info.id, state.instanceId, 'instance id preserved across update')
assert.equal(info.serverVersion, expectedVer, 'serverVersion updated')

const authHeaders = {
  origin,
  'content-type': 'application/json',
  authorization: `Bearer ${state.token}`,
  'x-expected-user': state.userId,
}
const msgs = await (await fetch(`${base}/api/conversations/${state.roomId}/messages`, { headers: authHeaders })).json()
assert.ok(msgs.some(m => m.text === 'Native rehearsal message'))
assert.ok(msgs.some(m => m.text === 'Live WAL message before backup'))

const post = await fetch(`${base}/api/conversations/${state.roomId}/messages`, {
  method: 'POST',
  headers: authHeaders,
  body: JSON.stringify({ text: 'Post-update v2 message', clientMessageId: 'native-msg-3' }),
})
assert.equal(post.status, 200, 'send post-update message')
EOF

step "Testing automatic rollback on destructive broken candidate v${broken_ver}"
broken_tar="$tmp/fioly-server-v${broken_ver}-linux-amd64.tar.gz"
make_candidate_archive "$broken_ver" "$broken_tar" broken
if run_fioly update --from-archive "$broken_tar" >"$tmp/broken.err" 2>&1; then
  die "Broken candidate update unexpectedly succeeded!"
fi
cat "$tmp/broken.err"
grep -qi 'rolled back' "$tmp/broken.err" || die "Expected automatic rollback notice"

PORT="$port" "$sandbox/current/value-brand-control" --healthcheck || die "--healthcheck failed after automatic rollback"
node --input-type=module - "$port" "$origin" "$next_ver" "$state_json" <<'EOF'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const [, , port, origin, expectedVer, statePath] = process.argv
const state = JSON.parse(readFileSync(statePath, 'utf8'))
const base = `http://127.0.0.1:${port}`

const info = await (await fetch(`${base}/api/server-info`, { headers: { origin } })).json()
assert.equal(info.id, state.instanceId)
assert.equal(info.serverVersion, expectedVer, 'current release restored after auto-rollback')

const authHeaders = {
  origin,
  authorization: `Bearer ${state.token}`,
  'x-expected-user': state.userId,
}
const msgs = await (await fetch(`${base}/api/conversations/${state.roomId}/messages`, { headers: authHeaders })).json()
assert.ok(msgs.some(m => m.text === 'Native rehearsal message'))
assert.ok(msgs.some(m => m.text === 'Live WAL message before backup'))
assert.ok(msgs.some(m => m.text === 'Post-update v2 message'), 'DB preserved through broken candidate auto-rollback')
EOF

step "Verifying tampered backup rejection and explicit fioly rollback to v${orig_ver}"
corrupt_backup="$tmp/corrupt-backup"
cp -a "$backup_dir" "$corrupt_backup"
printf 'tampered' >> "$corrupt_backup/app.sqlite"
if run_fioly rollback "$corrupt_backup" >"$tmp/corrupt-rb.err" 2>&1; then
  die "Tampered backup rollback unexpectedly succeeded!"
fi
grep -qi 'checksum' "$tmp/corrupt-rb.err" || die "Expected checksum error on tampered backup"

run_fioly rollback "$backup_dir"
PORT="$port" "$sandbox/current/value-brand-control" --healthcheck || die "--healthcheck failed after explicit rollback"

node --input-type=module - "$port" "$origin" "$orig_ver" "$state_json" <<'EOF'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const [, , port, origin, expectedVer, statePath] = process.argv
const state = JSON.parse(readFileSync(statePath, 'utf8'))
const base = `http://127.0.0.1:${port}`

const info = await (await fetch(`${base}/api/server-info`, { headers: { origin } })).json()
assert.equal(info.id, state.instanceId)
assert.equal(info.serverVersion, expectedVer, 'serverVersion restored to original backup version')

const authHeaders = {
  origin,
  authorization: `Bearer ${state.token}`,
  'x-expected-user': state.userId,
}
const msgs = await (await fetch(`${base}/api/conversations/${state.roomId}/messages`, { headers: authHeaders })).json()
assert.ok(msgs.some(m => m.text === 'Native rehearsal message'))
assert.ok(msgs.some(m => m.text === 'Live WAL message before backup'))
assert.ok(!msgs.some(m => m.text === 'Post-update v2 message'), 'post-backup message should be rolled back')
EOF

step "Testing service lifecycle wrappers (restart, logs, stop, start)"
run_fioly restart
run_fioly logs >/dev/null
run_fioly stop
if PORT="$port" "$sandbox/current/value-brand-control" --healthcheck >/dev/null 2>&1; then
  die "Server still responded after fioly stop"
fi
run_fioly start
PORT="$port" "$sandbox/current/value-brand-control" --healthcheck || die "--healthcheck failed after fioly start"

echo "test-native: ALL CHECKS PASSED (static musl, install, S2 CSP, live WAL backup, update, auto-rollback, explicit rollback, lifecycle)."
