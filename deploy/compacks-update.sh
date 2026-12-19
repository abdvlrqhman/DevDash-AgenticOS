#!/usr/bin/env bash
# Installs Compacks (github.com/abdvlrqhman/compacks, by Acme) for every member: DevDash's memory layer on every agent
# (apps/agent/src/compacks.ts runs it as the member, with their own ~/.compacks). One binary from the project's GitHub
# release, checked against the release's SHA-256 before anything is unpacked. Its own self-update stays off: members'
# sessions run it with COMPACKS_NO_UPDATE=1, and this root-owned install is what the Server page updates. Versioned dirs
# + a `current` symlink; keeps the previous version for rollback. Run as root; downloading runs as devdash-build.
# Usage: compacks-update.sh [version]   (default: the version DevDash is built and tested against, compacks.ts VERSION)
set -euo pipefail
main() {
[[ $(id -u) -eq 0 ]] || { echo "run as root" >&2; exit 1; }
BASE=${DEVDASH_COMPACKS_BASE:-/opt/devdash/compacks}
API=https://api.github.com/repos/abdvlrqhman/compacks/releases
case "$(uname -m)" in
  x86_64|amd64) TARGET=x86_64-unknown-linux-musl ;;
  aarch64|arm64) TARGET=aarch64-unknown-linux-musl ;;
  *) echo "Compacks has no build for $(uname -m)" >&2; exit 1 ;;
esac

TMP=$(runuser -u devdash-build -- mktemp -d)
# What root installs is checked and unpacked in a folder only root can write, so nothing can swap it in between.
ROOT_TMP=$(mktemp -d)
trap 'rm -rf "$TMP" "$ROOT_TMP"' EXIT
build() { runuser -u devdash-build -- "$@"; }
get() { build curl -fsSL --max-time "$1" -H 'User-Agent: devdash-compacks-update' "${@:2}"; }
VER=${1:-0.2.1}
VER=${VER#v}
[[ $VER =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "bad version: $1" >&2; exit 1; }
TAG=v$VER
ASSET=compacks-$TARGET.tar.gz
DIR="$BASE/$VER"

# A version installed before runs (no download), or is installed again from scratch (a half-done install is never
# kept). Its --version runs as devdash-build, never as root.
works() { build env HOME="$TMP" COMPACKS_NO_UPDATE=1 "$1" --version 2>/dev/null | grep -qx "compacks $VER"; }
if ! works "$DIR/bin/compacks"; then
  RELEASE=$(get 30 "$API/tags/$TAG")
  # Only this repository's own release downloads, only that tag's.
  URL="https://github.com/abdvlrqhman/compacks/releases/download/$TAG/$ASSET"
  grep -qF "\"$URL\"" <<<"$RELEASE" || { echo "release $TAG has no $ASSET (yet): nothing changed" >&2; exit 1; }
  get 300 -o "$TMP/$ASSET" "$URL"
  # The release publishes "<sha256>  <archive>" as compacks-<target>.sha256.
  get 30 -o "$TMP/$ASSET.sha256" "${URL%/*}/compacks-$TARGET.sha256"
  install -m 600 "$TMP/$ASSET" "$ROOT_TMP/$ASSET"
  SHA=$(awk '{print $1; exit}' "$TMP/$ASSET.sha256")
  [[ $SHA =~ ^[0-9a-f]{64}$ ]] || { echo "bad checksum file: nothing changed" >&2; exit 1; }
  echo "$SHA  $ROOT_TMP/$ASSET" | sha256sum -c --quiet - || { echo "checksum mismatch: nothing changed" >&2; exit 1; }
  # The archive holds the binary (and maybe its license and readme), nothing that leaves the folder.
  LIST=$(tar -tzf "$ROOT_TMP/$ASSET")
  grep -qE '(^|/)compacks$' <<<"$LIST" && ! grep -qE '(^/|(^|/)\.\.(/|$))' <<<"$LIST" || { echo "unexpected archive contents: nothing changed" >&2; exit 1; }
  mkdir "$ROOT_TMP/x" && tar -xzf "$ROOT_TMP/$ASSET" -C "$ROOT_TMP/x" --no-same-owner --no-same-permissions
  BIN=$(find "$ROOT_TMP/x" -type f -name compacks | head -1)
  rm -rf "$DIR"
  install -d -m 755 "$DIR/bin"
  # Root's and read-only to members, so no member's session can replace it for the others.
  install -m 755 -o root -g root "$BIN" "$DIR/bin/compacks"
  works "$DIR/bin/compacks" || { rm -rf "$DIR"; echo "compacks $VER doesn't run here: removed it, nothing changed" >&2; exit 1; }
fi
ln -sfn "$DIR" "$BASE/current.new" && mv -T "$BASE/current.new" "$BASE/current"
# The `compacks` command in members' shells, unless one is there already that isn't DevDash's: that one stays.
LINK=${DEVDASH_COMPACKS_LINK:-/usr/local/bin/compacks}
if [[ ! -e $LINK || "$(readlink -f "$LINK")" == "$BASE"/* ]]; then
  ln -sfn "$BASE/current/bin/compacks" "$LINK"
else
  echo "kept the existing $LINK ($(readlink -f "$LINK")); DevDash uses $BASE/current/bin/compacks"
fi

# Keep the two newest versions.
ls -1dt "$BASE"/[0-9]*/ | tail -n +3 | xargs -r rm -rf
echo "compacks: $VER"
}
main "$@"
