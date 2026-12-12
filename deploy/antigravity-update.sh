#!/usr/bin/env bash
# Installs Google's Antigravity CLI (agy) for every member. DevDash drives it over ACP (`agy acp`, apps/agent/src/
# harness.ts). The release is the one Google's own installer (antigravity.google/cli/install.sh) picks: the newest in
# its release manifest, checked against the manifest's SHA-512 before anything is unpacked. Versioned dirs + a `current`
# symlink; keeps the previous version for rollback. Run as root; downloading and unpacking run as devdash-build.
# Usage: antigravity-update.sh   (always the newest: the manifest names no other)
set -euo pipefail
main() {
[[ $(id -u) -eq 0 ]] || { echo "run as root" >&2; exit 1; }
BASE=/opt/devdash/antigravity
MANIFESTS=https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests
case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) echo "Antigravity has no build for $(uname -m)" >&2; exit 1 ;;
esac
PLATFORM=linux_$ARCH
if [[ -f /lib/libc.musl-x86_64.so.1 || -f /lib/libc.musl-aarch64.so.1 ]]; then PLATFORM=${PLATFORM}_musl; fi

TMP=$(runuser -u devdash-build -- mktemp -d)
# What root installs is checked and unpacked in a folder only root can write, so nothing can swap it in between.
ROOT_TMP=$(mktemp -d)
trap 'rm -rf "$TMP" "$ROOT_TMP"' EXIT
build() { runuser -u devdash-build -- "$@"; }
MANIFEST=$(build curl -fsSL --max-time 30 "$MANIFESTS/$PLATFORM.json")
field() { sed -n 's/.*"'"$1"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' <<<"$MANIFEST" | head -1; }
VER=$(field version) URL=$(field url) SHA=$(field sha512)
[[ $VER =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "bad version in the manifest: $VER" >&2; exit 1; }
[[ $SHA =~ ^[0-9a-f]{128}$ ]] || { echo "bad checksum in the manifest" >&2; exit 1; }
# Only Google's release bucket, and only that version's folder.
[[ $URL =~ ^https://storage\.googleapis\.com/antigravity-public/antigravity-cli/${VER//./\\.}-[0-9]+/[a-z0-9_-]+/[a-z0-9_]+\.tar\.gz$ ]] \
  || { echo "unexpected download address in the manifest: $URL" >&2; exit 1; }
DIR="$BASE/$VER"

# A version installed before runs, or is installed again from scratch (a half-done install is never kept). Its --version
# runs as devdash-build with a throwaway home: agy writes its settings there on first run.
works() { build env HOME="$TMP" AGY_CLI_DISABLE_AUTO_UPDATE=true "$1" --version >/dev/null 2>&1; }
if ! works "$DIR/bin/agy"; then
  build curl -fsSL --max-time 600 -o "$TMP/agy.tar.gz" "$URL"
  install -m 600 "$TMP/agy.tar.gz" "$ROOT_TMP/agy.tar.gz"
  echo "$SHA  $ROOT_TMP/agy.tar.gz" | sha512sum -c --quiet - || { echo "checksum mismatch: nothing changed" >&2; exit 1; }
  # The archive holds one file, the binary.
  [[ $(tar -tzf "$ROOT_TMP/agy.tar.gz") == antigravity ]] || { echo "unexpected archive contents: nothing changed" >&2; exit 1; }
  tar -xzf "$ROOT_TMP/agy.tar.gz" -C "$ROOT_TMP" --no-same-owner --no-same-permissions antigravity
  rm -rf "$DIR"
  install -d -m 755 "$DIR/bin"
  # Root's and read-only to members, so its self-updater leaves it alone. Tried where it's installed (/tmp may be noexec).
  install -m 755 -o root -g root "$ROOT_TMP/antigravity" "$DIR/bin/agy"
  works "$DIR/bin/agy" || { rm -rf "$DIR"; echo "agy $VER doesn't run here: removed it, nothing changed" >&2; exit 1; }
fi
ln -sfn "$DIR" "$BASE/current.new" && mv -T "$BASE/current.new" "$BASE/current"
# The `agy` command in members' shells, unless one is there already that isn't DevDash's (a member's own install, with
# its own version): that one stays. DevDash itself always runs $BASE/current/bin/agy.
LINK=/usr/local/bin/agy
if [[ ! -e $LINK || "$(readlink -f "$LINK")" == "$BASE"/* ]]; then
  ln -sfn "$BASE/current/bin/agy" "$LINK"
else
  echo "kept the existing $LINK ($(readlink -f "$LINK")); DevDash uses $BASE/current/bin/agy"
fi

# Keep the two newest versions.
ls -1dt "$BASE"/[0-9]*/ | tail -n +3 | xargs -r rm -rf
echo "antigravity: $VER"
}
main "$@"
