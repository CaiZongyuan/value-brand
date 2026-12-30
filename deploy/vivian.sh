#!/usr/bin/env bash
set -euo pipefail
umask 077

die() { echo "Vivian: $*" >&2; exit 1; }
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
mkdir -p -- "$state"
state=$(cd -- "$state" && pwd -P)
exec 9>"$state/.lock"
flock -n 9 || die 'Another operation holds the instance lock.'
docker compose version >/dev/null
if [[ ! -s $state/project ]]; then
  [[ $action == install || $action == rollback ]] || die 'Install this instance first.'
  openssl rand -hex 10 > "$state/project"
fi
project=vivian-$(<"$state/project")
[[ $project =~ ^vivian-[a-f0-9]{20}$ ]] || die 'Invalid project identifier.'
mkdir -p "$state/releases" "$state/backups"
current=$state/current
registry=ghcr.io/caizongyuan/value-brand
files=(release.env instance.env app.env compose.yaml centrifugo.json)

# Shell values normally take precedence over --env-file, including variables
# left over from a development checkout. Only use the saved instance settings.
unset APP_IMAGE APP_PORT WS_PORT VOLUME_ID COMPOSE_PROFILES COMPOSE_ENV_FILES
unset BETTER_AUTH_URL BETTER_AUTH_SECRET CENTRIFUGO_TOKEN_SECRET CENTRIFUGO_API_KEY
unset NEW_API_SESSION_SECRET NEW_API_ENCRYPTION_KEY

field() { sed -n "s/^$2=//p" "$1"; }

compose() {
  local dir=$1
  shift
  local options=() trusted=() origin ip_origins=''
  if grep -qx 'MODEL_GATEWAY=new-api' "$dir/app.env"; then options+=(--profile model-gateway); fi
  # Share only explicit HTTPS IP origins with Centrifugo. Keep app.env in raw mode.
  IFS=, read -ra trusted <<< "$(field "$dir/app.env" TRUSTED_ORIGINS)"
  for origin in "${trusted[@]}"; do
    if [[ $origin =~ ^[[:space:]]*(https://(([0-9]{1,3}\.){3}[0-9]{1,3}|\[[a-f0-9:]+\])(:[0-9]{1,5})?)[[:space:]]*$ ]]; then
      ip_origins+="${ip_origins:+ }${BASH_REMATCH[1]%:443}"
    fi
  done
  if [[ -n $ip_origins ]]; then options+=(-f "$deploy/compose.direct.yaml"); fi
  VIVIAN_WS_IP_ORIGINS="$ip_origins" docker compose -p "$project" -f "$dir/compose.yaml" "${options[@]}" \
    --env-file "$dir/instance.env" --env-file "$dir/release.env" --env-file "$dir/volume.env" "$@"
}

start() { compose "$1" up -d --wait --wait-timeout 120 --pull never --remove-orphans; }
stop() { compose "$1" --profile model-gateway down; }
ensure_images() {
  local images image
  images=$(compose "$1" config --images)
  while IFS= read -r image; do
    # Compose may attempt a network pull for an already imported digest.
    if [[ $image != *@sha256:* ]] || ! docker image inspect "$image" >/dev/null 2>&1; then
      compose "$1" pull --policy missing
      return
    fi
  done <<< "$images"
}

reapply() {
  ensure_images "$current"
  if ! grep -qx 'MODEL_GATEWAY=new-api' "$current/app.env"; then
    compose "$current" --profile model-gateway rm -sf new-api
  fi
  start "$current"
}

initialize() {
  local url=${VIVIAN_URL:-} app_port=${VIVIAN_APP_PORT:-4310} ws_port=${VIVIAN_WS_PORT:-8000}
  [[ -n $url ]] || read -rp 'Public HTTPS origin (https://vivian.example.com): ' url
  url=${url%/}
  [[ $url =~ ^https://[a-zA-Z0-9][a-zA-Z0-9.-]*(:[0-9]{1,5})?$ ]] || die 'Expected an HTTPS origin.'
  [[ $app_port =~ ^[0-9]{1,5}$ && $ws_port =~ ^[0-9]{1,5}$ ]] || die 'Invalid local ports.'
  {
    echo "BETTER_AUTH_URL=$url"
    echo "APP_PORT=$app_port"
    echo "WS_PORT=$ws_port"
    for key in BETTER_AUTH_SECRET CENTRIFUGO_TOKEN_SECRET CENTRIFUGO_API_KEY NEW_API_SESSION_SECRET NEW_API_ENCRYPTION_KEY; do
      printf '%s=' "$key"
      openssl rand -hex 32
    done
  } > "$next/instance.env"
  cp "${VIVIAN_CONFIG:-$deploy/app.env.example}" "$next/app.env"
  chmod 600 "$next/app.env"
}

bootstrap() {
  local email=${VIVIAN_ADMIN_EMAIL:-} password
  [[ -n $email ]] || read -rp 'Administrator email: ' email
  if [[ -n ${VIVIAN_ADMIN_PASSWORD_FILE:-} ]]; then
    password=$(<"$VIVIAN_ADMIN_PASSWORD_FILE")
  else
    read -rsp 'Administrator password (12-128 characters): ' password
    echo
  fi
  [[ $email != *$'\n'* && $password != *$'\n'* && $password != *$'\r'* ]] || die 'Expected one line per credential.'
  printf '%s\n%s\n' "$email" "$password" | compose "$next" run --rm --no-deps --pull never -T app \
    node --import tsx --input-type=module -e "$(<"$deploy/bootstrap.mjs")"
}

resolve_release() {
  local channel=$1 tag=${argument:-$1} digest image version old_version
  [[ $channel == stable || $channel == beta ]] || die 'Choose stable or beta.'
  local semver='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-beta(\.(0|[1-9][0-9]*))?)?$'
  [[ -z $argument || $argument =~ $semver ]] || die "$usage"
  echo "Resolving $registry:$tag ($channel)"
  if [[ ${VIVIAN_PRELOADED:-0} == 1 ]]; then
    # Resolve the registry tag independently of local tags. The version label is checked below.
    digest=$(docker buildx imagetools inspect "$registry:$tag" --format '{{.Manifest.Digest}}')
  else
    digest=$(docker pull --platform linux/amd64 "$registry:$tag" | sed -n 's/^Digest: //p')
  fi
  [[ $digest =~ ^sha256:[a-f0-9]{64}$ ]] || die 'Missing image digest.'
  image=$registry@$digest
  version=$(docker image inspect -f '{{.Os}}/{{.Architecture}} v{{index .Config.Labels "org.opencontainers.image.version"}}' "$image")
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
      reapply
      exit 0
    fi
    # GNU version sort puts a bare release before its beta. Promote that pair explicitly.
    if [[ $old_version != "$version-beta" && $old_version != "$version-beta."* ]]; then
      printf '%s\n' "$old_version" "$version" | sort -VC || die 'Use rollback with a matching backup to downgrade.'
    fi
  fi
  printf -v release 'CHANNEL=%s\nVERSION=%s\nAPP_IMAGE=%s\n' "$channel" "$version" "$image"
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
  (cd -- "$1" && sha256sum "${files[@]}" data.tar | cmp - SHA256SUMS) || die 'Incomplete or damaged backup.'
}

snapshot() {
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
  if [[ -d $current ]]; then start "$current"; fi
  rm -f "$state/pending"
}

begin() {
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
  rm -f "$current/.previous-models"
}

if [[ $action == status ]]; then
  echo "Project: $project ($state)"
  if [[ -f $state/pending ]]; then echo 'Interrupted operation. Run install to recover.'; fi
  [[ -d $current ]] || die 'No active version.'
  cat "$current/release.env"
  compose "$current" ps -a
  exit
fi
if [[ -f $state/pending ]]; then recover; fi
if [[ $action == sync-models ]]; then
  sync_models
  exit
fi
if [[ $action == backup ]]; then
  [[ -d $current ]] || die 'Install this instance first.'
  begin backup
  start "$current"
  rm "$state/pending"
  trap - EXIT
  exit
fi
if [[ $action == install && -d $current ]]; then
  [[ -z $argument || $argument == "$(field "$current/release.env" VERSION)" ]] || die 'Use update to change versions.'
  reapply
  exit
fi

case $action in
  install)
    channel=stable
    if [[ $argument == *-beta || $argument == *-beta.* ]]; then channel=beta; fi
    resolve_release "${VIVIAN_CHANNEL:-$channel}" ;;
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
    verify_backup "$argument" ;;
esac
generation=$(openssl rand -hex 8)
next=$state/releases/$generation
mkdir "$next"
echo "VOLUME_ID=$project-$generation" > "$next/volume.env"
if [[ $action == rollback ]]; then
  for file in "${files[@]}"; do cp "$argument/$file" "$next/"; done
else
  if [[ $action == install ]]; then
    initialize
  else
    cp "$current/instance.env" "$current/app.env" "$next/"
  fi
  printf '%s' "$release" > "$next/release.env"
  cp "$deploy/compose.yaml" "$next/"
  cp "$deploy/../infra/centrifugo/config.json" "$next/centrifugo.json"
fi
chmod 644 "$next/centrifugo.json"
compose "$next" config -q
ensure_images "$next"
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
