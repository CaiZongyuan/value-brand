#!/usr/bin/env bash
# Offline GHCR fixture. All containers, snapshots, migrations and health checks
# run on the local Docker engine. Optionally seed from a previous deploy/ and image.
set -euo pipefail
umask 077
base=${1:?Expected a locally built server image}
previous=${2:-}
seed_image=${3:-$base}
cli=$(type -P docker)
"$cli" image inspect "$base" >/dev/null
"$cli" image inspect "$seed_image" >/dev/null
deploy=$(cd "$(dirname "$0")" && pwd -P)
mode=sse
unset VIVIAN_REALTIME VIVIAN_PRELOADED
export VIVIAN_WS_PORT=unused
if [[ -n $previous ]]; then
  [[ -f $previous/vivian.sh ]] || exit 1
  mode=centrifugo
  export VIVIAN_WS_PORT=0
fi
tmp=$(mktemp -d)
export fixture=$tmp
export VIVIAN_CHANNEL=beta VIVIAN_URL=https://vivian.example.test
export VIVIAN_APP_PORT=0 VIVIAN_ADMIN_EMAIL=owner@example.test
export VIVIAN_ADMIN_PASSWORD_FILE=$tmp/password VIVIAN_CONFIG=$tmp/config
export COMPOSE_PROGRESS=quiet
openssl rand -hex 24 > "$tmp/password"
repo=vivian-test-$(openssl rand -hex 8)
cleanup() {
  local project file
  for file in "$tmp"/*/project; do
    [[ -s $file ]] || continue
    project=vivian-$(<"$file")
    command docker ps -aq --filter "label=com.docker.compose.project=$project" | xargs -r "$cli" rm -f >/dev/null
    command docker network ls -q --filter "label=com.docker.compose.project=$project" | xargs -r "$cli" network rm >/dev/null
    command docker volume ls -q --filter "name=^$project-" | xargs -r "$cli" volume rm >/dev/null
  done
  command docker image ls "$repo" --format '{{.Repository}}:{{.Tag}}' | xargs -r "$cli" image rm >/dev/null
  rm -rf -- "$tmp"
}
trap cleanup EXIT

build() {
  local version=$1 image=$repo:v$1 id
  command docker build --network none --pull=false --build-arg "BASE=${3:-$base}" --label "org.opencontainers.image.version=$version" \
    -q -t "$image" -f - "$tmp" >/dev/null <<EOF
ARG BASE
FROM \${BASE}
${2:-}
EOF
  id=$(command docker image inspect -f '{{.Id}}' "$image")
  echo "$image" > "$tmp/${id#sha256:}"
  echo "$id" > "$tmp/v$version"
}
build 0.1.0-beta.1 '' "$seed_image"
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
cp "$tmp/v0.1.0-beta.1" "$tmp/beta"
cp "$tmp/v0.1.0" "$tmp/stable"
direct=https://203.0.113.8:8443
app() { command docker exec -i "$project-app-1" "$@"; }
exercise() {
  app node --input-type=module -e "$(<"$deploy/test-data.mjs")" "$1" "$modules" "$mode" "${2:-$VIVIAN_URL}" < "$tmp/password"
}

check_transport() {
  if [[ $mode == sse ]]; then
    grep -qx 'REALTIME=sse' "$current/release.env"
    [[ ! -e $current/centrifugo.json && ! -e $current/compose.centrifugo.yaml ]]
    if grep -Eq '^(WS_PORT|CENTRIFUGO_)' "$current/instance.env"; then exit 1; fi
    [[ $(command docker ps -a --filter "label=com.docker.compose.project=$project" --format '{{.Names}}') == "$project-app-1" ]]
  else
    local origins
    origins=$(command docker exec "$project-realtime-1" printenv CENTRIFUGO_CLIENT_ALLOWED_ORIGINS)
    [[ $origins == "$VIVIAN_URL https://localhost app://localhost $direct" ]]
  fi
  exercise verify "$direct"
}

check() {
  cmp "$tmp/keys" "$current/instance.env"
  grep -qx "VERSION=v0.1.0-beta.$1" "$current/release.env"
  check_transport
}

for modules in empty community; do
  echo "Testing $modules ($mode)"
  export VIVIAN_HOME=$tmp/$modules
  current=$VIVIAN_HOME/current
  sed "s/^MODULES=.*/MODULES=$modules/" "$deploy/app.env.example" > "$tmp/config"
  if [[ $mode == centrifugo ]]; then
    VIVIAN_REALTIME=centrifugo bash "$previous/vivian.sh" install
  else
    run install
  fi
  project=vivian-$(<"$VIVIAN_HOME/project")
  exercise seed
  echo "TRUSTED_ORIGINS=$direct,https://other.example.test" >> "$current/app.env"
  cp "$current/instance.env" "$tmp/keys"
  VIVIAN_ADMIN_PASSWORD_FILE=/missing run install
  exercise verify
  run status
  run update v0.1.0-beta.1
  check 1
  if [[ -n $previous ]]; then
    bash "$previous/vivian.sh" backup
    prior_backups=("$VIVIAN_HOME"/backups/*)
  fi
  (
    flock -n 8
    reject update
  ) 8>"$VIVIAN_HOME/.lock"
  reject update v0.1.0-beta.4
  run update v0.1.0-beta.2
  check 2
  reject update v0.1.0-beta.1
  rm -f "$tmp/failed"
  VIVIAN_REALTIME=sse reject update v0.1.0-beta.3
  grep -qx failed "$tmp/failed"
  check 2
  run backup
  original=$VIVIAN_HOME/backups/$(<"$current/previous")
  cp -r "$original" "$tmp/corrupt-$modules"
  echo changed >> "$tmp/corrupt-$modules/data.tar"
  reject rollback "$tmp/corrupt-$modules"
  app sh -c 'echo changed > /data/attachment'
  run rollback
  check 1
  run update
  grep -qx 'VERSION=v0.1.0' "$current/release.env"
  grep -qx 'CHANNEL=stable' "$current/release.env"
  reject update v0.1.0-beta.2
  exercise verify "$direct"

  if [[ $mode == centrifugo ]]; then
    VIVIAN_REALTIME=sse run install
    mode=sse
    check_transport
    compatible=$VIVIAN_HOME/backups/$(<"$current/previous")
    mode=centrifugo
    VIVIAN_REALTIME=centrifugo run update v0.1.0
    check_transport
    VIVIAN_REALTIME=sse run rollback "$compatible"
    cmp "$tmp/keys" "$current/instance.env"
    exercise verify "$direct"
    original=${prior_backups[0]}
  fi

  # Restore the first generation under another project, with no existing state.
  export VIVIAN_HOME=$tmp/restored-$modules
  current=$VIVIAN_HOME/current
  run rollback "$original"
  project=vivian-$(<"$VIVIAN_HOME/project")
  check 1
done
echo 'Both templates passed install, retry, locking, channel, recovery, rollback and clean restore.'
