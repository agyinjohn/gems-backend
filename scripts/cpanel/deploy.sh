#!/usr/bin/env bash
#
# Upload a prepared bundle to a cPanel Node.js app over SSH, install its
# packages when they changed, restart it, and check it answers.
#
#   scripts/cpanel/deploy.sh <bundle-dir> <item>...
#
# Each <item> is a file or folder inside <bundle-dir>. Folders are mirrored
# (files the bundle no longer has are removed from that folder on the server);
# anything not listed — node_modules, .env, tmp, logs, uploads — is never
# touched.
#
# Settings, from the environment:
#   CPANEL_HOST, CPANEL_USER      the SSH login
#   CPANEL_SSH_PORT               default 22
#   CPANEL_APP_PATH               the app's folder, absolute (/home/you/gems-api)
#   CPANEL_NODE_VENV              optional: the app's "activate" script, from the
#                                 command cPanel shows to enter its environment
#   CPANEL_HEALTH_URL             optional: a URL that must answer 2xx afterwards
#   SSH_KEY_FILE                  optional: private key to log in with
set -euo pipefail

die() { echo "::error::$*" >&2; exit 1; }

[ $# -ge 2 ] || die "usage: $0 <bundle-dir> <item>..."
bundle=$1; shift
[ -d "$bundle" ] || die "No bundle at $bundle"

: "${CPANEL_HOST:?CPANEL_HOST is not set}"
: "${CPANEL_USER:?CPANEL_USER is not set}"
: "${CPANEL_APP_PATH:?CPANEL_APP_PATH is not set}"
port=${CPANEL_SSH_PORT:-22}
app=${CPANEL_APP_PATH%/}

# A mistyped path with --delete could empty the wrong folder, so be strict:
# absolute, at least two levels deep, no "..", nothing to need quoting.
case "$app" in
  /*/*) ;;
  *) die "CPANEL_APP_PATH must be an absolute path to the app's own folder, e.g. /home/you/gems-api" ;;
esac
case "$app" in *..*) die "CPANEL_APP_PATH must not contain '..'" ;; esac
[[ "$app" =~ ^[A-Za-z0-9._/@+-]+$ ]] || die "CPANEL_APP_PATH has characters this script won't pass to the server"
if [ -n "${CPANEL_NODE_VENV:-}" ]; then
  [[ "$CPANEL_NODE_VENV" =~ ^/[A-Za-z0-9._/@+-]+$ ]] || die "CPANEL_NODE_VENV must be an absolute path to an activate script"
fi

ssh_cmd=(ssh -p "$port" -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=20 -o ServerAliveInterval=15)
[ -n "${SSH_KEY_FILE:-}" ] && ssh_cmd+=(-i "$SSH_KEY_FILE" -o IdentitiesOnly=yes)
remote="$CPANEL_USER@$CPANEL_HOST"
on_server() { "${ssh_cmd[@]}" "$remote" "$1"; }

echo "Deploying to $remote:$app"
on_server "test -d '$app'" || die "$app does not exist on the server. Create the Node.js app in cPanel first (Setup Node.js App), then deploy."

# Packages are reinstalled only when package.json / package-lock.json change.
deps_now=$(cat "$bundle/package.json" "$bundle/package-lock.json" 2>/dev/null | sha256sum | cut -d' ' -f1)
deps_then=$(on_server "cat '$app/.deploy-deps' 2>/dev/null || true")
has_modules=$(on_server "test -e '$app/node_modules/.package-lock.json' -o -e '$app/node_modules/express' -o -e '$app/node_modules/next' && echo yes || true")

for item in "$@"; do
  src="$bundle/$item"
  [ -e "$src" ] || die "The bundle has no $item"
  if [ -d "$src" ]; then
    echo "  syncing $item/"
    rsync -az --delete-delay -e "${ssh_cmd[*]}" "$src/" "$remote:$app/$item/"
  else
    echo "  copying $item"
    rsync -az -e "${ssh_cmd[*]}" "$src" "$remote:$app/$item"
  fi
done

if [ "$deps_now" != "$deps_then" ] || [ -z "$has_modules" ]; then
  echo "Installing packages (package list changed)"
  activate=""
  if [ -n "${CPANEL_NODE_VENV:-}" ]; then
    on_server "test -f '$CPANEL_NODE_VENV'" || die "CPANEL_NODE_VENV: no file at $CPANEL_NODE_VENV. Copy the path from the command cPanel shows at the top of the app's page in Setup Node.js App."
    activate="source '$CPANEL_NODE_VENV' && "
  elif on_server "test -L '$app/node_modules'"; then
    # cPanel (CloudLinux) keeps packages in the app's environment and links
    # node_modules to it. npm run outside that environment would replace the
    # link with a folder of its own, and the app would stop finding them.
    die "This app's node_modules is managed by cPanel. Set CPANEL_NODE_VENV to the app's activate script (see DEPLOYING.md)."
  fi
  # npm install, not npm ci: on CloudLinux node_modules is a symlink into the
  # app's environment, and npm ci would delete it.
  on_server "${activate}cd '$app' && npm install --omit=dev --no-audit --no-fund && echo '$deps_now' > .deploy-deps"
else
  echo "Packages unchanged; skipping install"
fi

echo "Restarting"
on_server "mkdir -p '$app/tmp' && touch '$app/tmp/restart.txt'"

if [ -n "${CPANEL_HEALTH_URL:-}" ]; then
  echo "Checking $CPANEL_HEALTH_URL"
  for i in $(seq 1 12); do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$CPANEL_HEALTH_URL" || true)
    if [ "${code:0:1}" = "2" ]; then echo "Up (HTTP $code)"; exit 0; fi
    echo "  not yet (HTTP ${code:-none}), retrying"
    sleep 10
  done
  die "$CPANEL_HEALTH_URL did not answer after the deploy. Check the app's log in cPanel (Setup Node.js App, or stderr.log in the app folder)."
fi
echo "Done"
