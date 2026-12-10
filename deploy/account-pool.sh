#!/usr/bin/env bash
# Runs as the member. Only the pinned executable is shared between this member's sign-ins.
set -euo pipefail
umask 077
(( UID >= 1000 && UID < 65534 )) || { echo 'Open Account pool as a regular DevDash member.' >&2; exit 1; }
action=${1:-}
script_dir=$(cd "$(dirname "$0")" && pwd)
root="$HOME/.opencode-profiles"
cache="$HOME/.cache/devdash/account-pool"
version=8.1.8
bin="$cache/$version/cli-proxy-api"
mkdir -p "$root" "$cache"
# This directory holds executable code. A shared or redirected cache is unsuitable.
private_dir() {
  [[ -d "$1" && ! -L "$1" && -O "$1" && $(stat -c %a "$1") == 700 ]] ||
    { echo "Account pool requires a private, member-owned directory: $1" >&2; exit 1; }
}
private_dir "$cache"
exec 9>"$cache/setup.lock"
flock -w 90 9
case "$action" in
  init|codex|antigravity|claude)
    profile=account-pool
    for ((i=2; ; i++)); do
      dir="$root/$profile"
      [[ ! -e "$dir" && ! -L "$dir" || -f "$dir/.devdash-pool-v1" ]] && break
      profile="account-pool-$i"
    done
    ;;
  start)
    profile=${2:-}
    [[ "$profile" =~ ^account-pool(-[0-9]+)?$ ]] || exit 1
    dir="$root/$profile"
    [[ -f "$dir/.devdash-pool-v1" ]] || exit 1
    ;;
  *) exit 2 ;;
esac
# A failed device flow should stay visible in the DevDash terminal.
if [[ -t 0 && "$action" != start && "$action" != init ]]; then
  trap 'echo "Account setup did not finish." >&2; read -r -p "Press Enter to close. " _ || true' ERR
fi
tmp=$(mktemp -d "$cache/.install-XXXXXXXX")
stage=''
trap 'rm -rf -- "$tmp"; if [[ -n "$stage" ]]; then rm -rf -- "$stage"; fi' EXIT
if [[ ! -x "$bin" ]]; then
  case $(uname -m) in
    x86_64) arch=amd64; hash=4b43724a787d24f01fb09bde8e6b2374a42b167eb9a79208acd32b44977039b7 ;;
    aarch64) arch=aarch64; hash=fc0dd172ac19de782aadfea04cae08cc3079e7127ca786990184f2f408ee88b5 ;;
    *) echo 'Account pool requires Linux x86_64 or aarch64.' >&2; exit 1 ;;
  esac
  curl -fsSL --retry 2 --max-time 60 "https://github.com/router-for-me/CLIProxyAPI/releases/download/v$version/CLIProxyAPI_${version}_linux_${arch}_no-plugin.tar.gz" -o "$tmp/release"
  (cd "$tmp" && echo "$hash  release" | sha256sum --check --status && tar -xzf release cli-proxy-api LICENSE)
  mkdir -p "$cache/$version"
  install -m 600 "$tmp/LICENSE" "$cache/$version/LICENSE"
  mv "$tmp/cli-proxy-api" "$bin"
  chmod 700 "$bin"
fi
if [[ ! -f "$dir/.devdash-pool-v1" ]]; then
  stage=$(mktemp -d "$root/.pool-XXXXXXXX")
  mkdir "$stage/accounts"
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj '/CN=DevDash account pool' \
    -addext 'subjectAltName=IP:127.0.0.1' -keyout "$stage/tls.key" -out "$stage/tls.pem" 2>/dev/null
  node --input-type=module - "$stage" "$dir" <<'JS'
import { createServer } from 'node:net'
import { randomBytes, randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
const [stage, dir] = process.argv.slice(2)
const server = createServer()
await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
const { port } = server.address()
await new Promise(resolve => server.close(resolve))
const key = randomBytes(32).toString('hex')
writeFileSync(stage + '/port', String(port))
writeFileSync(stage + '/client-key', key)
writeFileSync(stage + '/proxy.yaml', JSON.stringify({
  'config-version': 8,
  server: { 'server-id': randomUUID(), host: '127.0.0.1', port, tls: { enable: true, cert: dir + '/tls.pem', key: dir + '/tls.key' } },
  management: { 'disable-control-panel': true, 'disable-auto-update-panel': true },
  access: { 'api-keys': [key] }, oauth: { 'auth-dir': dir + '/accounts' }, routing: { strategy: 'round-robin' }
}))
JS
  touch "$stage/.devdash-pool-v1"
  mv -nT "$stage" "$dir"
  [[ ! -e "$stage" ]] || { echo 'Profile already exists. Retry setup.' >&2; exit 1; }
  stage=''
fi
private_dir "$dir"
private_dir "$dir/accounts"
cd "$dir"
# Keep sign-in and inference available if a customized configuration cannot be metered.
node "$script_dir/../apps/agent/src/account-pool-config.ts" "$dir" || echo 'Token metering is unavailable for this pool.' >&2
proxy=(/usr/bin/env -i "HOME=$HOME" "PATH=/usr/local/bin:/usr/bin:/bin" "LANG=${LANG:-C.UTF-8}" "TERM=${TERM:-xterm}" "$bin")
# A running proxy reads its listener key pair only at startup. Gracefully reload
# our own idle process when it is still presenting the old CA certificate.
if [[ -f listener.pem ]] && pane_pid=$(tmux -L devdash-pool display-message -p -t "=$profile:" '#{pane_pid}' 2>/dev/null) &&
    [[ "$pane_pid" =~ ^[0-9]+$ && "$(readlink "/proc/$pane_pid/exe")" == "$bin" ]]; then
  port=$(<port)
  [[ "$port" =~ ^[0-9]+$ ]] || exit 1
  presented=$(timeout 3 openssl s_client -connect "127.0.0.1:$port" -CAfile tls.pem -verify_return_error </dev/null 2>/dev/null | openssl x509 -noout -fingerprint -sha256 2>/dev/null) || presented=''
  if [[ "$presented" == "$(openssl x509 -in tls.pem -noout -fingerprint -sha256)" ]]; then
    if [[ -n "$(ss -Htn state established "( sport = :$port )")" ]]; then
      echo 'The pool is serving a request. Retry sync after it finishes.' >&2
      exit 1
    fi
    kill -TERM "$pane_pid"
    for ((attempt=0; attempt<100; attempt++)); do
      tmux -L devdash-pool has-session -t "=$profile" 2>/dev/null || break
      sleep 0.1
    done
    if tmux -L devdash-pool has-session -t "=$profile" 2>/dev/null; then
      echo 'The pool is still finishing its previous requests. Retry sync shortly.' >&2
      exit 1
    fi
  fi
fi
# A separate tmux server keeps the proxy alive across DevDash upgrades and terminal closures.
if ! tmux -L devdash-pool has-session -t "=$profile" 2>/dev/null; then
  tmux -L devdash-pool -f /dev/null new-session -d -s "$profile" -c "$dir" "${proxy[@]}" -config "$dir/proxy.yaml" -local-model 9>&-
fi
flock -u 9
if [[ "$action" != start && "$action" != init ]]; then
  flag="-$action-login"
  [[ "$action" != codex ]] || flag=-codex-device-login
  echo "After sign-in, this account joins DevDash Account Pool in your connected T3 Code instance."
  "${proxy[@]}" -config "$dir/proxy.yaml" -local-model -no-browser "$flag"
  node "$script_dir/sync-t3-pool.mjs" || echo "Account saved. Retry Sync to T3 Code in Agent setup."
  read -r -p 'Press Enter to close this tab. ' _ || true
fi
