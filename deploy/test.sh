#!/usr/bin/env bash
# Offline GHCR fixture. All containers, snapshots, migrations and health checks
# run on the local Docker engine. Pass a locally built server image as $1.
set -euo pipefail
umask 077
base=${1:?Expected a locally built server image}
cli=$(type -P docker)
"$cli" image inspect "$base" >/dev/null
deploy=$(cd "$(dirname "$0")" && pwd -P)
tmp=$(mktemp -d)
export fixture=$tmp
export VIVIAN_HOME=$tmp/instance VIVIAN_CHANNEL=beta VIVIAN_URL=https://vivian.example.test
export VIVIAN_APP_PORT=0 VIVIAN_WS_PORT=0 VIVIAN_ADMIN_EMAIL=owner@example.test
export VIVIAN_ADMIN_PASSWORD_FILE=$tmp/password VIVIAN_CONFIG=$tmp/config
export COMPOSE_PROGRESS=quiet
openssl rand -hex 24 > "$tmp/password"
cp "$deploy/app.env.example" "$tmp/config"
repo=vivian-test-$(openssl rand -hex 8)
cleanup() {
  local project
  if [[ -s $VIVIAN_HOME/project ]]; then
    project=vivian-$(<"$VIVIAN_HOME/project")
    command docker ps -aq --filter "label=com.docker.compose.project=$project" | xargs -r "$cli" rm -f >/dev/null
    command docker network ls -q --filter "label=com.docker.compose.project=$project" | xargs -r "$cli" network rm >/dev/null
    command docker volume ls -q --filter "name=^$project-" | xargs -r "$cli" volume rm >/dev/null
  fi
  command docker image ls "$repo" --format '{{.Repository}}:{{.Tag}}' | xargs -r "$cli" image rm >/dev/null
  rm -rf -- "$tmp"
}
trap cleanup EXIT

build() {
  local version=$1 image=$repo:v$1 id
  command docker build --network none --pull=false --build-arg "BASE=$base" --label "org.opencontainers.image.version=$version" \
    -q -t "$image" -f - "$tmp" >/dev/null <<EOF
ARG BASE
FROM \${BASE}
${2:-}
EOF
  id=$(command docker image inspect -f '{{.Id}}' "$image")
  echo "$image" > "$tmp/${id#sha256:}"
  echo "$id" > "$tmp/v$version"
}
build 0.1.0-beta.1
build 0.1.0-beta.2
build 0.1.0-beta.3 'CMD ["sh", "-ec", "echo failed > /data/app.sqlite; echo failed > /data/attachment; exit 1"]'
build 0.1.0

# Model the pull output and map immutable registry references to local tags.
# Classic Docker image stores have no RepoDigests for locally built images.
docker() {
  local arg ref registry=ghcr.io/caizongyuan/value-brand args=()
  if [[ $1 == pull ]]; then
    ref=${!#}
    [[ $ref == "$registry:"* && -s $fixture/${ref##*:} ]] || return 1
    echo "Digest: $(<"$fixture/${ref##*:}")"
    return
  fi
  for arg in "$@"; do
    if [[ $arg == "$registry@sha256:"* ]]; then
      arg=$(<"$fixture/${arg##*:}")
    elif [[ $arg == */release.env ]]; then
      ref=$(sed -n 's/^APP_IMAGE=//p' "$arg")
      arg=$fixture/mock.env
      echo "APP_IMAGE=$(<"$fixture/${ref##*:}")" > "$arg"
    fi
    args+=("$arg")
  done
  if [[ $1 == compose && " $* " == *' up '* && $(<"$fixture/mock.env") == *:v0.1.0-beta.3 ]]; then
    if command docker "${args[@]}"; then return 0; fi
    # Prove that the destructive entrypoint ran before the automatic recovery.
    command docker cp "vivian-$(<"$VIVIAN_HOME/project")-app-1:/data/attachment" "$fixture/failed"
    return 1
  fi
  command docker "${args[@]}"
}
export -f docker
run() { bash "$deploy/vivian.sh" "$@"; }
reject() { if run "$@"; then echo "Unexpected success: $*" >&2; exit 1; fi; }
current=$VIVIAN_HOME/current
cp "$tmp/v0.1.0-beta.1" "$tmp/beta"
cp "$tmp/v0.1.0" "$tmp/stable"
run install
project=vivian-$(<"$VIVIAN_HOME/project")
app() { command docker exec -i "$project-app-1" "$@"; }
exercise() { app node --input-type=module -e "$(<"$deploy/test-data.mjs")" "$@" < "$tmp/password"; }
exercise seed
direct=https://203.0.113.8:8443
echo "TRUSTED_ORIGINS=$direct,https://other.example.test" >> "$current/app.env"
cp "$current/instance.env" "$tmp/keys"
check() {
  cmp "$tmp/keys" "$current/instance.env"
  grep -qx "VERSION=v0.1.0-beta.$1" "$current/release.env"
  exercise verify "$direct"
}
unset VIVIAN_ADMIN_PASSWORD_FILE VIVIAN_ADMIN_EMAIL
run install
origins=$(command docker exec "$project-realtime-1" printenv CENTRIFUGO_CLIENT_ALLOWED_ORIGINS)
[[ $origins == "$VIVIAN_URL https://localhost app://localhost $direct" ]]
exercise verify
run status
run update v0.1.0-beta.1
check 1
(
  flock -n 8
  reject update
) 8>"$VIVIAN_HOME/.lock"
reject update v0.1.0-beta.4
run update v0.1.0-beta.2
check 2
reject update v0.1.0-beta.1
reject update v0.1.0-beta.3
grep -qx failed "$tmp/failed"
check 2
run backup
cp -r "$VIVIAN_HOME/backups/$(<"$current/previous")" "$tmp/corrupt"
echo changed >> "$tmp/corrupt/data.tar"
reject rollback "$tmp/corrupt"
app sh -c 'echo changed > /data/attachment'
run rollback
check 1
run update
grep -qx 'VERSION=v0.1.0' "$current/release.env"
grep -qx 'CHANNEL=stable' "$current/release.env"
reject update v0.1.0-beta.2
exercise verify "$direct"
echo 'Install, retry, locking, channel, backup, failed migration recovery and rollback passed.'
