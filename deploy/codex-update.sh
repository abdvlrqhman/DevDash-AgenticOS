#!/usr/bin/env bash
# Installs Codex for every member: OpenAI's official ACP adapter for it (the @agentclientprotocol/codex-acp package),
# which brings the @openai/codex CLI it was built for. DevDash drives the adapter over ACP (apps/agent/src/codex.ts);
# the sign-in and the terminal app are that same Codex (`codex-acp cli …`). npm checks every package against the
# registry's integrity hash. Versioned dirs + a `current` symlink; keeps the previous version for rollback. Run as root.
# Usage: codex-update.sh [version]   (default: latest)
set -euo pipefail
main() {
[[ $(id -u) -eq 0 ]] || { echo "run as root" >&2; exit 1; }
VER="${1:-$(npm view @agentclientprotocol/codex-acp version)}"
[[ $VER =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "bad version: $VER" >&2; exit 1; }
BASE=/opt/devdash/codex
DIR="$BASE/$VER"
# Installed code only ever runs as the build user here, never as root. `cli -V` is Codex's own version (the adapter
# answers any --version itself), so it checks Codex's binary for this machine came too.
runs() { runuser -u devdash-build -- "$DIR/bin/codex-acp" --version >/dev/null 2>&1 && runuser -u devdash-build -- "$DIR/bin/codex-acp" cli -V >/dev/null 2>&1; }

# A version installed before runs, or is installed again from scratch (a half-done install is never kept).
if ! runs; then
  rm -rf "$DIR"
  install -d -o devdash-build -g devdash-build "$DIR"
  # No package scripts: Codex's binary for this machine comes as an optional dependency (@openai/codex-linux-x64).
  runuser -u devdash-build -- bash -c "cd '$DIR' && npm init -y >/dev/null && npm install '@agentclientprotocol/codex-acp@$VER' --ignore-scripts --no-fund --no-audit --loglevel=error"
  chown -R root:root "$DIR" && chmod -R go-w "$DIR"
  install -d "$DIR/bin" && ln -sfn ../node_modules/@agentclientprotocol/codex-acp/dist/index.js "$DIR/bin/codex-acp"
  runs || { rm -rf "$DIR"; echo "codex $VER doesn't run here: removed it, nothing changed" >&2; exit 1; }
fi
ln -sfn "$DIR" "$BASE/current.new" && mv -T "$BASE/current.new" "$BASE/current"
# Codex runs sandboxed commands with the bubblewrap it ships (none is on PATH here), found next to its binary, so it
# can't be moved. deploy/apparmor/devdash-codex-sandbox names that path for every version: say so if this one moved it.
compgen -G "$DIR/node_modules/@openai/codex-linux-*/vendor/*/codex-resources/bwrap" >/dev/null \
  || echo "warning: Codex $VER keeps its bubblewrap elsewhere: update deploy/apparmor/devdash-codex-sandbox, or its sandbox can't run commands" >&2
# The `codex` command in members' shells, unless one is there already that isn't DevDash's (a member's own install,
# with its own version): that one stays. DevDash itself always runs $BASE/current/bin/codex-acp.
LINK=/usr/local/bin/codex
if [[ ! -e $LINK || "$(readlink -f "$LINK")" == "$BASE"/* ]]; then
  ln -sfn "$BASE/current/node_modules/@openai/codex/bin/codex.js" "$LINK"
else
  echo "kept the existing $LINK ($(readlink -f "$LINK")); DevDash uses $BASE/current/bin/codex-acp"
fi

# Keep the two newest versions.
ls -1dt "$BASE"/[0-9]*/ | tail -n +3 | xargs -r rm -rf
echo "codex: $(runuser -u devdash-build -- "$BASE/current/bin/codex-acp" cli -V 2>/dev/null), adapter $VER"
}
main "$@"
