#!/usr/bin/env bash
# Deploys Second Brain to an Ubuntu server you reach as root over ssh. Run it
# from your own machine:
#
#   app/deploy/deploy.sh            # first time: installs everything
#   app/deploy/deploy.sh            # afterwards: ships code, rebuilds, restarts
#
# Idempotent. Ships source with rsync rather than cloning on the server, so the
# server needs no GitHub credential.
#
# Settings come from the environment, or from the vault's .env (the vault is
# found the same way the app finds it). Required:
#   DEPLOY_HOST          ssh destination with root, e.g. an ~/.ssh/config alias
#   DEPLOY_PUBLIC_HOST   the domain or bare IP Caddy serves (https://<this>)
#   DEPLOY_VAULT_DIR     the vault checkout on the server
# Optional:
#   DEPLOY_APP_USER      Unix user that owns the vault and runs the app (default: secondbrain; created if missing)
#   DEPLOY_APP_DIR       where the app is installed (default: /opt/secondbrain-app)
#   DEPLOY_HERMES_HOME   Hermes home on the server, for the agents module (default: ~APP_USER/.hermes)
#   EXTRA_CADDY_IMPORT   Caddyfile snippets for other sites on the same box, comma separated
#   DEPLOY_REDIRECT_FROM another host (e.g. the bare IP) that 308-redirects to DEPLOY_PUBLIC_HOST
#   DEPLOY_PAUSE_FILE    a file that holds an agent dispatcher off while the build runs (org module)
#   DEPLOY_NO_ROLLBACK=1 leave a failed deploy in place instead of putting the previous build back
#   DEPLOY_EMBED=1       install the nightly embed timer (needs a local Ollama service)
#   DEPLOY_DB_BACKUP=1   install the nightly pg_dump-to-B2 timer (needs b2store for the app user)
#   DEPLOY_VAULT_SYNC=1  install the vault sync timer (tools/sbsync.py as the app user, role agent, every 15 min;
#                        the app user needs push access to the vault repo; docs/sync.md)
#   ORG_DISPATCH=on      install the dispatch timer (zen-agent bots; docs/zen-runtime.md). Also read from
#                        the server's /etc/secondbrain/env, so setting it there is enough
#   DEPLOY_MODULES       the server's module list, when it differs from this machine's MODULES
#                        (e.g. voice here, livestream there); else MODULES. Core features (projects, org, board,
#                        usage, summaries) install the timers and PATH wrappers their manifests name
#                        (server/src/features/<name>/manifest.ts; `secondbrain features list`). The rest:
#                        agents: agents-sync, and (if the vault's .secondbrain/zen-agent builds) zen-agent-serve,
#                        ZEN_SERVE_TOKEN/ZEN_AGENT_URL/ZEN_AGENT_TOKEN, zen-agent on PATH (docs/zen-agent.md 3.6)
#                        usage: usage-sync, credits-sync, the usage importer
#                        projects: projects-render, the kiosk feed token, cli-areas and cli-projects on PATH
#                        org: the sb_org role, cli-org on PATH · board: board-reclaim, cli-board on PATH · map: map-build, metrics
#                        livestream: the minute poller and Caddy's /public/ files
#                        social: the minute post-publisher and reauth check, cli-social on PATH
#                        garden: the nightly vault gardener timer
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_ROOT="$(cd "$HERE/.." && pwd)"
ENGINE_ROOT="$(cd "$APP_ROOT/.." && pwd)"
if [[ "$(basename "$ENGINE_ROOT")" == ".secondbrain" || "$(basename "$ENGINE_ROOT")" == ".zovo" ]]; then VAULT_ROOT_LOCAL="$(dirname "$ENGINE_ROOT")"; else VAULT_ROOT_LOCAL="$ENGINE_ROOT"; fi
VAULT_ROOT_LOCAL="${VAULT_ROOT:-$VAULT_ROOT_LOCAL}"
# The commit this deploy is shipping, written into the app's build-info file so
# the running app can say which version is live. A caller that already knows which
# commit it shipped wins (the server's deploy watcher does); otherwise this asks
# the checkout, with safe.directory set for the case where the deploy runs as root
# over a checkout another user owns. Empty when this is not a checkout at all.
ENGINE_COMMIT="${ENGINE_COMMIT:-$(git -c safe.directory="$ENGINE_ROOT" -C "$APP_ROOT" rev-parse HEAD 2>/dev/null || true)}"
# Read only the settings this script uses, literally: the vault's env file holds
# keys and hashes whose `$` sequences a shell `source` would expand (or trip
# set -u on). A value already in the environment wins.
ENV_FILE="${DEPLOY_ENV_FILE:-$VAULT_ROOT_LOCAL/.env}"
read_env() {
  local key=$1 line val
  [[ -n "${!key:-}" || ! -f "$ENV_FILE" ]] && return 0
  line=$(grep -E "^(export +)?$key=" "$ENV_FILE" | tail -n 1) || return 0
  val=${line#*=}; val=${val%$'\r'}
  if [[ $val == \"*\" || $val == \'*\' ]]; then val=${val:1:${#val}-2}; fi
  printf -v "$key" '%s' "$val"; export "$key"
}
for k in DEPLOY_HOST DEPLOY_PUBLIC_HOST DEPLOY_VAULT_DIR DEPLOY_APP_USER DEPLOY_APP_DIR DEPLOY_HERMES_HOME \
         EXTRA_CADDY_IMPORT DEPLOY_REDIRECT_FROM DEPLOY_PAUSE_FILE DEPLOY_EMBED DEPLOY_DB_BACKUP DEPLOY_VAULT_SYNC DEPLOY_MODULES MODULES \
         DEPLOY_NO_ROLLBACK ORG_DISPATCH; do
  read_env "$k"
done

HOST="${DEPLOY_HOST:?set DEPLOY_HOST (ssh destination with root)}"
PUBLIC_HOST="${DEPLOY_PUBLIC_HOST:?set DEPLOY_PUBLIC_HOST (domain or IP)}"
VAULT_DIR="${DEPLOY_VAULT_DIR:?set DEPLOY_VAULT_DIR (vault checkout on the server)}"
APP_USER="${DEPLOY_APP_USER:-secondbrain}"
APP_DIR="${DEPLOY_APP_DIR:-/opt/secondbrain-app}"
HERMES_HOME_REMOTE="${DEPLOY_HERMES_HOME:-}"
EXTRA_IMPORT="${EXTRA_CADDY_IMPORT:-}"
REDIRECT_FROM="${DEPLOY_REDIRECT_FROM:-}"
PAUSE_FILE="${DEPLOY_PAUSE_FILE:-}"
WITH_EMBED="${DEPLOY_EMBED:-0}"
WITH_BACKUP="${DEPLOY_DB_BACKUP:-0}"
WITH_VAULT_SYNC="${DEPLOY_VAULT_SYNC:-0}"
NO_ROLLBACK="${DEPLOY_NO_ROLLBACK:-0}"
WITH_DISPATCH="${ORG_DISPATCH:-off}"
# The module list without spaces, so it travels to the server as one safe word.
MODS="$(printf '%s' "${DEPLOY_MODULES:-${MODULES:-}}" | tr -d ' ')"
for v in "$APP_USER" "$APP_DIR" "$VAULT_DIR" "$PUBLIC_HOST" "$HERMES_HOME_REMOTE" "$EXTRA_IMPORT" "$REDIRECT_FROM" "$PAUSE_FILE" "$MODS" "$WITH_EMBED" "$WITH_BACKUP" "$WITH_VAULT_SYNC" "$WITH_DISPATCH" "$ENGINE_COMMIT" "$NO_ROLLBACK"; do
  [[ "$v" =~ ^[A-Za-z0-9._/@:,-]*$ ]] || { echo "unsafe character in setting: $v"; exit 1; }
done

echo "→ shipping source to $HOST:$APP_DIR"
ssh "$HOST" "mkdir -p $APP_DIR"
# /data is anchored: the app's runtime folder (app/data) stays on the server, but a source folder that happens
# to be called data (server/src/addons/data) still ships. Unanchored, it silently dropped the warehouse addon's code (then named data).
rsync -az --delete \
  --exclude node_modules --exclude dist --exclude 'web/dist' --exclude /data --exclude vault-sync \
  --exclude .git --exclude .DS_Store \
  "$APP_ROOT/" "$HOST:$APP_DIR/"
# The vault sync is one stdlib Python file from tools/, outside app/: ship it next to the app.
# The rsync above excludes vault-sync, so a deploy that runs without DEPLOY_VAULT_SYNC=1 (the server's
# own deploy-watch, say) leaves an installed sync in place instead of deleting it and failing the
# timer every 15 minutes (2026-10-26: the vault stopped syncing after exactly such a deploy).
if [ "$WITH_VAULT_SYNC" = 1 ]; then
  ssh "$HOST" "mkdir -p $APP_DIR/vault-sync"
  rsync -az "$ENGINE_ROOT/tools/sbsync.py" "$HOST:$APP_DIR/vault-sync/sbsync.py"
fi

echo "→ provisioning and restarting"
ssh "$HOST" "APP_DIR=$APP_DIR VAULT=$VAULT_DIR APP_USER=$APP_USER PUBLIC_HOST=$PUBLIC_HOST HERMES_HOME_REMOTE=$HERMES_HOME_REMOTE EXTRA_IMPORT=$EXTRA_IMPORT REDIRECT_FROM=$REDIRECT_FROM PAUSE_FILE=$PAUSE_FILE MODS=$MODS WITH_EMBED=$WITH_EMBED WITH_BACKUP=$WITH_BACKUP WITH_VAULT_SYNC=$WITH_VAULT_SYNC WITH_DISPATCH=$WITH_DISPATCH ENGINE_COMMIT=$ENGINE_COMMIT NO_ROLLBACK=$NO_ROLLBACK bash -s" <<'REMOTE'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
# A fresh server has no app user yet: create it (with a home, for ~/.hermes and ~/.claude).
if ! id "$APP_USER" >/dev/null 2>&1; then
  echo "  creating unix user $APP_USER"
  useradd --system --create-home --shell /bin/bash "$APP_USER"
fi
[ -d "$VAULT" ] || { echo "vault missing at $VAULT: clone it there and chown -R $APP_USER: $VAULT"; exit 1; }
APP_HOME="$(getent passwd "$APP_USER" | cut -d: -f6)"
HERMES_HOME_REMOTE="${HERMES_HOME_REMOTE:-$APP_HOME/.hermes}"
render() { sed -e "s#@APP_USER@#$APP_USER#g" -e "s#@APP_DIR@#$APP_DIR#g" -e "s#@VAULT_DIR@#$VAULT#g" -e "s#@HERMES_HOME@#$HERMES_HOME_REMOTE#g" -e "s#@APP_HOME@#$APP_HOME#g" "$1"; }
# The same substitutions, on stdin: a wrapper generated from the feature table has no file to pass to render().
render_stream() { sed -e "s#@APP_USER@#$APP_USER#g" -e "s#@APP_DIR@#$APP_DIR#g" -e "s#@VAULT_DIR@#$VAULT#g" -e "s#@HERMES_HOME@#$HERMES_HOME_REMOTE#g" -e "s#@APP_HOME@#$APP_HOME#g"; }
has() { [[ ",$MODS," == *",$1,"* ]]; }
TIMERS=()

# ---- packages (first run only) ----
# Wait out unattended-upgrades instead of failing on its lock. NodeSource's
# setup script reports an `apt update` lock failure yet exits 0, after which
# the install below quietly picked Ubuntu's Node 18 (no npm) on 2026-09-30.
echo 'DPkg::Lock::Timeout "300";' > /etc/apt/apt.conf.d/90wait-for-lock
node_major() { command -v node >/dev/null && node -p 'process.versions.node.split(".")[0]' || echo 0; }
if [ "$(node_major)" -lt 22 ] || ! command -v npm >/dev/null; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  [ -f /etc/apt/sources.list.d/nodesource.sources ] || [ -f /etc/apt/sources.list.d/nodesource.list ] \
    || { echo "NodeSource repo was not added"; exit 1; }
  apt-get install -y nodejs
fi
[ "$(node_major)" -ge 22 ] || { echo "node $(node -v) is too old; need 22"; exit 1; }
if ! command -v psql >/dev/null; then
  apt-get install -y postgresql postgresql-contrib
fi
PGV=$(psql --version | grep -oE '[0-9]+' | head -1)
dpkg -s "postgresql-$PGV-pgvector" >/dev/null 2>&1 || apt-get install -y "postgresql-$PGV-pgvector"
if ! command -v caddy >/dev/null; then
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update && apt-get install -y caddy
fi
# IP certificates need the ACME profiles support that landed in 2.11.4.
CADDY_V=$(caddy version | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
if [ "$(printf '%s\n2.11.4\n' "$CADDY_V" | sort -V | head -1)" != "2.11.4" ]; then
  apt-get update && apt-get install -y --only-upgrade caddy
fi

# ---- database: peer auth over the unix socket, no password to leak ----
systemctl enable --now postgresql
sudo -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='$APP_USER'" | grep -q 1 \
  || sudo -u postgres createuser "$APP_USER"
sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='secondbrain'" | grep -q 1 \
  || sudo -u postgres createdb -O "$APP_USER" secondbrain
# The migration creates the extension; only a superuser may, so do it here.
sudo -u postgres psql -d secondbrain -c 'CREATE EXTENSION IF NOT EXISTS vector' >/dev/null

# ---- env file: created once, then only ever edited by hand ----
install -d -m 750 -o root -g "$APP_USER" /etc/secondbrain
if [ ! -f /etc/secondbrain/env ]; then
  install -m 640 -o root -g "$APP_USER" "$APP_DIR/deploy/env.example" /etc/secondbrain/env
fi

# projects module: a kiosk's read-only feed token, generated here once and never printed.
if has projects; then
  grep -qE '^PROJECTS_FEED_TOKEN=.{32,}' /etc/secondbrain/env \
    || echo "PROJECTS_FEED_TOKEN=$(openssl rand -hex 32)" >> /etc/secondbrain/env
fi

# org module: the row-level-security role its migration grants. The app user may not
# CREATE ROLE, so it is made here; its password lands only in the env file.
if has org; then
  sudo -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='sb_org'" | grep -q 1 \
    || sudo -u postgres psql -qc "CREATE ROLE sb_org LOGIN"
  if ! grep -qE '^SB_ORG_DB_URL=' /etc/secondbrain/env; then
    SB_ORG_PW=$(openssl rand -hex 24)
    sudo -u postgres psql -qc "ALTER ROLE sb_org PASSWORD '$SB_ORG_PW'"
    echo "SB_ORG_DB_URL=postgres://sb_org:$SB_ORG_PW@127.0.0.1:5432/secondbrain" >> /etc/secondbrain/env
    unset SB_ORG_PW
  fi
fi

# ---- hold an agent dispatcher off while node_modules and dist are rebuilt: an agent
# woken in that window finds no CLI. Removed after the migration, and on any exit.
PAUSED_BY_DEPLOY=
if [ -n "$PAUSE_FILE" ] && [ ! -e "$PAUSE_FILE" ]; then
  install -d -o "$APP_USER" -g "$APP_USER" "$(dirname "$PAUSE_FILE")"
  echo "deploy in progress ($(date -u +%FT%TZ))" > "$PAUSE_FILE"; chown "$APP_USER:$APP_USER" "$PAUSE_FILE"
  PAUSED_BY_DEPLOY=1
  trap 'rm -f "$PAUSE_FILE"' EXIT
  for _ in $(seq 1 24); do pgrep -u "$APP_USER" -f 'claude -p' >/dev/null || break; echo "  waiting for a running agent to finish"; sleep 5; done
fi

# ---- keep the build that is running now, so a bad one can be undone ----
# dist/ and the build file only: node_modules is hundreds of megabytes and the
# previous dist runs on the new one. data/ is excluded from the deploy rsync, so
# this copy survives future deploys.
ROLLBACK_DIR="$APP_DIR/data/rollback"
PREV_VERSION="unknown"
PREV_COMMIT=""
if [ -f "$APP_DIR/data/build-info.json" ]; then
  PREV_COMMIT="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("commit") or "")' "$APP_DIR/data/build-info.json" 2>/dev/null || true)"
  PREV_VERSION="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("version") or "unknown")' "$APP_DIR/data/build-info.json" 2>/dev/null || echo unknown)"
fi
rm -rf "$ROLLBACK_DIR"
if [ -f "$APP_DIR/server/dist/index.js" ]; then
  install -d -o "$APP_USER" -g "$APP_USER" "$ROLLBACK_DIR"
  cp -a "$APP_DIR/server/dist" "$ROLLBACK_DIR/server-dist"
  [ -d "$APP_DIR/web/dist" ] && cp -a "$APP_DIR/web/dist" "$ROLLBACK_DIR/web-dist"
  [ -f "$APP_DIR/data/build-info.json" ] && cp -a "$APP_DIR/data/build-info.json" "$ROLLBACK_DIR/build-info.json"
  chown -R "$APP_USER:$APP_USER" "$ROLLBACK_DIR"
  echo "→ kept the running build for rollback: v$PREV_VERSION ${PREV_COMMIT:0:7}"
fi

# Is the app answering? Its own route, public by design, so no session is needed.
# Retries cover a slow start; PORT comes from the app's env file, not this script.
health_ok() {
  local port
  port="$(grep -m1 -E '^PORT=' /etc/secondbrain/env 2>/dev/null | cut -d= -f2)"
  port="${port:-5123}"
  for _ in $(seq 1 "${1:-15}"); do
    curl -fsS --max-time 5 "http://127.0.0.1:$port/api/health" 2>/dev/null | grep -q '"ok"' && return 0
    sleep 2
  done
  return 1
}

# Put the previous build back and bring the app up on it. Called when this deploy
# does not come up: a build that failed halfway leaves dist/ partial, and a build
# that starts and then dies leaves nothing serving. Code only: migrations are
# forward-only, so a schema change this deploy applied stays applied.
rollback() {
  if [ "${NO_ROLLBACK:-0}" = 1 ]; then
    echo "✗ deploy failed and DEPLOY_NO_ROLLBACK=1: leaving this build in place"
    return 1
  fi
  if [ ! -f "$ROLLBACK_DIR/server-dist/index.js" ]; then
    echo "✗ deploy failed and there is no previous build to go back to (first deploy?)"
    return 1
  fi
  echo "→ rolling back to the build that was running before this deploy: v$PREV_VERSION ${PREV_COMMIT:0:7}"
  systemctl stop secondbrain >/dev/null 2>&1 || true
  rm -rf "$APP_DIR/server/dist" "$APP_DIR/web/dist"
  cp -a "$ROLLBACK_DIR/server-dist" "$APP_DIR/server/dist"
  [ -d "$ROLLBACK_DIR/web-dist" ] && cp -a "$ROLLBACK_DIR/web-dist" "$APP_DIR/web/dist"
  [ -f "$ROLLBACK_DIR/build-info.json" ] && cp -a "$ROLLBACK_DIR/build-info.json" "$APP_DIR/data/build-info.json"
  chown -R "$APP_USER:$APP_USER" "$APP_DIR/server/dist" "$APP_DIR/web/dist" "$APP_DIR/data"
  systemctl start secondbrain
  if systemctl is-active --quiet secondbrain && health_ok; then
    echo "✓ rolled back: secondbrain is serving the previous build, v$PREV_VERSION ${PREV_COMMIT:0:7}"
    return 0
  fi
  journalctl -u secondbrain -n 30 --no-pager
  echo "✗ the rollback did not come up either: secondbrain is not serving"
  return 1
}

# ---- build ----
chown -R "$APP_USER:$APP_USER" "$APP_DIR"
install -d -o "$APP_USER" -g "$APP_USER" "$APP_DIR/data"
# Built beside the live tree and swapped in (deploy/build-release.sh): an in-place npm ci empties node_modules
# under any CLI an agent runs meanwhile, and a failed build here leaves the running one whole.
if ! sudo -u "$APP_USER" bash "$APP_DIR/deploy/build-release.sh" "$APP_DIR"; then
  echo "✗ the build failed"
  if rollback; then exit 3; fi
  exit 4
fi
if ! sudo -u "$APP_USER" bash -c "cd $APP_DIR && DATABASE_URL='postgres:///secondbrain?host=/var/run/postgresql' npm run migrate:up"; then
  echo "✗ the migration failed"
  if rollback; then exit 3; fi
  exit 4
fi
# node_modules, dist and the schema are whole again: let the dispatcher spawn.
if [ -n "$PAUSED_BY_DEPLOY" ]; then rm -f "$PAUSE_FILE"; echo "→ dispatcher unpaused"; fi

# ---- what is live: the version and the commit, for the app's info panel ----
# /opt/secondbrain-app has no .git (the rsync above excludes it), so the app cannot
# ask git which commit it is; it reads this file instead. data/ is excluded from the
# rsync, so the file survives the next deploy's --delete.
if [ -n "${ENGINE_COMMIT:-}" ]; then
  python3 - "$APP_DIR/package.json" "$APP_DIR/data/build-info.json" "$ENGINE_COMMIT" "$(date -u +%FT%TZ)" <<'PY'
import json, sys
pkg, out, commit, built_at = sys.argv[1:5]
try:
    version = json.load(open(pkg)).get('version', '0.0.0')
except Exception:
    version = '0.0.0'
with open(out, 'w') as fh:
    json.dump({'version': version, 'commit': commit, 'builtAt': built_at}, fh, indent=2, sort_keys=True)
PY
  chown "$APP_USER:$APP_USER" "$APP_DIR/data/build-info.json"
fi
# The vault is a git checkout: tell git to ignore the editor's atomic-write
# temp files in case the sync runs in the instant one exists.
grep -qxF '.*.sb-*.tmp' "$VAULT/.git/info/exclude" 2>/dev/null \
  || echo '.*.sb-*.tmp' >> "$VAULT/.git/info/exclude"

# ---- zen-agent serve: the chat host behind /api/zen (agents module, docs/zen-agent.md 3.6). zen-agent ships
# in the engine (a sibling of app/), not under app/, so this script's own rsync of app/ never carries it: build
# it from the vault's pinned copy instead. Optional - a vault without .secondbrain/zen-agent just skips this,
# and the agents module's Claude Code chat still works without it.
ZEN_BUILT=0
if has agents; then
  ZEN_SRC="$VAULT/.zovo/zen-agent"
  [ -d "$ZEN_SRC" ] || ZEN_SRC="$VAULT/.secondbrain/zen-agent"
  if [ -d "$ZEN_SRC" ]; then
    ZEN_DIR="$APP_HOME/zen-agent"
    install -d -o "$APP_USER" -g "$APP_USER" "$ZEN_DIR"
    sudo -u "$APP_USER" rsync -a --delete --exclude node_modules --exclude dist --exclude .git "$ZEN_SRC/" "$ZEN_DIR/"
    if sudo -u "$APP_USER" bash -c "cd $ZEN_DIR && npm ci --no-audit --no-fund && npm run build"; then
      ZEN_BUILT=1
      # ZEN_SERVE_TOKEN is the serve process's own bearer token; ZEN_AGENT_URL/ZEN_AGENT_TOKEN are how the app
      # server reaches it (env.example documents both as the same string). Generated once, like PROJECTS_FEED_TOKEN.
      grep -qE '^ZEN_SERVE_TOKEN=.{16,}' /etc/secondbrain/env || echo "ZEN_SERVE_TOKEN=$(openssl rand -hex 32)" >> /etc/secondbrain/env
      grep -qE '^ZEN_AGENT_URL=' /etc/secondbrain/env || echo "ZEN_AGENT_URL=http://127.0.0.1:8791" >> /etc/secondbrain/env
      grep -qE '^ZEN_AGENT_TOKEN=.+' /etc/secondbrain/env \
        || echo "ZEN_AGENT_TOKEN=$(grep -m1 -E '^ZEN_SERVE_TOKEN=' /etc/secondbrain/env | cut -d= -f2-)" >> /etc/secondbrain/env
    else
      echo "! zen-agent build failed; the chat page's zen-agent harness will stay unreachable (Claude Code chat is unaffected)"
    fi
  fi
fi

# ---- CLI wrappers on the app user's PATH, so an agent's `Bash(cli-org *)` rule matches ----
# Core features name their wrappers and timers in their manifests (server/src/features/<name>/manifest.ts);
# cli-features reads the manifests without a config or a database.
features() { sudo -u "$APP_USER" -H /usr/bin/node --no-warnings "$APP_DIR/server/dist/cli-features.js" "$@" --modules "$MODS"; }
# Deprecated (one release): SUMMARIES=on in the server's env file used to install the summaries timer; it is a module now.
if grep -qsE '^SUMMARIES=on$' /etc/secondbrain/env && ! has summaries; then
  echo "! SUMMARIES=on is deprecated: add summaries to DEPLOY_MODULES. Treating it as on for this deploy."
  MODS="${MODS:+$MODS,}summaries"
fi
# The vault's own tables (docs/warehouse.md): applied after the engine's, never rolled back with it.
# A failing vault migration is reported and left for the owner; the engine deploy stands.
if has warehouse; then
  if sudo -u "$APP_USER" bash -c "set -a; . /etc/secondbrain/env; set +a; cd $APP_DIR && DATABASE_URL='postgres:///secondbrain?host=/var/run/postgresql' /usr/bin/node --no-warnings server/dist/cli-warehouse.js migrate"; then
    echo "→ vault warehouse migrations applied"
  else
    echo "! vault warehouse migrations failed: run 'secondbrain warehouse migrate' on the server and fix the file it names"
  fi
fi
install -d -o "$APP_USER" -g "$APP_USER" "$APP_HOME/.local/bin"
for w in $(features wrappers); do
  # The script comes from the feature table (server/src/features/registry.ts), not a file, so a command and the
  # wrapper an agent's `Bash(cli-x *)` rule matches cannot drift. rm first: a symlink here (zen-agent -> dist/src/cli.js
  # from an earlier `npm link`) would make the redirect overwrite its target.
  rm -f "$APP_HOME/.local/bin/$w"
  features wrapper "$w" | render_stream > "$APP_HOME/.local/bin/$w"
  chown "$APP_USER:$APP_USER" "$APP_HOME/.local/bin/$w"; chmod 755 "$APP_HOME/.local/bin/$w"
done
# zen-agent ships as a file: it is the chat host's own entry, not a feature CLI.
if [ "$ZEN_BUILT" = 1 ]; then
  rm -f "$APP_HOME/.local/bin/zen-agent"
  render "$APP_DIR/deploy/bin/zen-agent" > "$APP_HOME/.local/bin/zen-agent"
  chown "$APP_USER:$APP_USER" "$APP_HOME/.local/bin/zen-agent"; chmod 755 "$APP_HOME/.local/bin/zen-agent"
fi

# ---- services ----
render "$APP_DIR/deploy/secondbrain.service" > /etc/systemd/system/secondbrain.service
if has usage; then
  # A laptop's usage-push runs this over ssh as root and pipes its wire lines in.
  render "$APP_DIR/deploy/secondbrain-usage-import" > /usr/local/bin/secondbrain-usage-import
  chmod 755 /usr/local/bin/secondbrain-usage-import
fi
# Non-core modules name their timers in their addon manifest (server/src/addons/<name>/manifest.ts),
# so the generator below installs them; nothing is hardcoded here any more.
[ "$ZEN_BUILT" = 1 ] && render "$APP_DIR/deploy/zen-agent-serve.service" > /etc/systemd/system/zen-agent-serve.service
# Compatibility: ORG_DISPATCH=on with org enabled installed this addon before it had its own module name.
grep -qsE '^ORG_DISPATCH=on$' /etc/secondbrain/env && WITH_DISPATCH=on
if has org && [ "$WITH_DISPATCH" = on ] && ! has dispatch; then MODS="${MODS:+$MODS,}dispatch"; fi

# The manifests and generate.ts are the only source of recurring unit text. `apply` runs in
# units-only mode here because deploy.sh preserves an existing /etc/secondbrain/env by design.
BASE_UNITS=""
[ "$WITH_EMBED" = 1 ] && BASE_UNITS="secondbrain-embed"
[ "$WITH_BACKUP" = 1 ] && BASE_UNITS="${BASE_UNITS:+$BASE_UNITS,}secondbrain-db-backup"
[ "$WITH_VAULT_SYNC" = 1 ] && BASE_UNITS="${BASE_UNITS:+$BASE_UNITS,}secondbrain-vault-sync"
MODULES="$MODS" VAULT_ROOT="$VAULT" SB_CONFIG_UNITS_ONLY=1 SB_CONFIG_BASE_UNITS="$BASE_UNITS" \
  SB_APP_USER="$APP_USER" SB_APP_DIR="$APP_DIR" SB_VAULT_DIR="$VAULT" SB_HERMES_HOME="$HERMES_HOME_REMOTE" \
  SB_UNIT_DIR=/etc/systemd/system SB_ENV_FILE=/etc/secondbrain/env \
  /usr/bin/node --no-warnings "$APP_DIR/server/dist/cli-config.js" apply
for u in $(features units); do TIMERS+=("$u.timer"); done
[ "$WITH_EMBED" = 1 ] && TIMERS+=("secondbrain-embed.timer")
[ "$WITH_BACKUP" = 1 ] && TIMERS+=("secondbrain-db-backup.timer")
[ "$WITH_VAULT_SYNC" = 1 ] && TIMERS+=("secondbrain-vault-sync.timer")

install -d -o caddy -g caddy /var/log/caddy
ip_host() { [[ "$1" =~ ^[0-9.]+$ ]]; }
GLOBAL=""
SNI=""
if ip_host "$PUBLIC_HOST"; then SNI="$PUBLIC_HOST"; elif [ -n "$REDIRECT_FROM" ] && ip_host "$REDIRECT_FROM"; then SNI="$REDIRECT_FROM"; fi
if [ -n "$SNI" ]; then
  GLOBAL=$'{\n\tcert_issuer acme {\n\t\tprofile shortlived\n\t}\n\t# Clients connecting by IP send no SNI; tell Caddy which cert to serve them.\n\tdefault_sni '"$SNI"$'\n}'
fi
PUBLIC_FILES=""
if has livestream; then
  PUBLIC_FILES=$'\n\t# Public, no login: summaries a timer writes for a public page (no private data).\n\thandle_path /public/* {\n\t\troot * /var/lib/secondbrain-public\n\t\theader Access-Control-Allow-Origin *\n\t\theader Cache-Control "public, max-age=20"\n\t\tfile_server\n\t}\n'
fi
REDIRECT=""
if [ -n "$REDIRECT_FROM" ]; then
  # PUBLIC_ORIGIN names the public host, so a login posted from another host would
  # fail the origin check. Send it there; 308 keeps the method.
  REDIRECT=$'\nhttps://'"$REDIRECT_FROM"$' {\n\tredir https://'"$PUBLIC_HOST"$'{uri} 308\n}\n'
fi
IMPORT_LINES=""
IFS=',' read -r -a IMPORTS <<< "$EXTRA_IMPORT"
for f in "${IMPORTS[@]}"; do
  [ -n "$f" ] || continue
  [ -f "$f" ] || touch "$f"   # keep the import valid before that site exists
  IMPORT_LINES+="import $f"$'\n'
done
python3 - "$APP_DIR/deploy/Caddyfile.template" "$PUBLIC_HOST" "$GLOBAL" "$IMPORT_LINES" "$PUBLIC_FILES" "$REDIRECT" > /etc/caddy/Caddyfile <<'PY'
import sys
t = open(sys.argv[1]).read()
for key, value in (('@GLOBAL_OPTIONS@', sys.argv[3]), ('@PUBLIC_HOST@', sys.argv[2]), ('@EXTRA_IMPORT@', sys.argv[4]),
                   ('@PUBLIC_FILES@', sys.argv[5]), ('@REDIRECT@', sys.argv[6])):
    t = t.replace(key, value)
print(t, end='')
PY
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
# validate runs as root and opens the log file, leaving it root-owned; the
# caddy user then cannot open it and the reload fails.
chown -R caddy:caddy /var/log/caddy
systemctl daemon-reload
systemctl enable caddy secondbrain >/dev/null
# The chat host's kanban tools read BOARD_TOKEN (zen.json kanban.tokenEnv). It goes in its own 0600 file and a
# drop-in for this one unit, never in /etc/secondbrain/env: BOARD_URL+BOARD_TOKEN in the shared env would switch
# every process's cli-board to the HTTPS door. Minted once, as the owner; revoke with `cli-board token revoke`.
if [ "$ZEN_BUILT" = 1 ] && has board && [ ! -s /etc/secondbrain/zen-serve.env ]; then
  ZEN_BOARD_OUT=$(sudo -u "$APP_USER" -H "$APP_HOME/.local/bin/cli-board" token create "${ZEN_BOARD_AGENT:-owner}" --label "zen chat serve" 2>&1) || true
  ZEN_BOARD_TOKEN=$(printf '%s' "$ZEN_BOARD_OUT" | grep -o 'sbb_[A-Za-z0-9_-]*' | head -1)
  if [ -n "$ZEN_BOARD_TOKEN" ]; then
    install -m 0600 -o "$APP_USER" -g "$APP_USER" /dev/null /etc/secondbrain/zen-serve.env
    printf 'BOARD_TOKEN=%s\n' "$ZEN_BOARD_TOKEN" > /etc/secondbrain/zen-serve.env
  else
    echo "! no board token minted for zen-agent serve (ZEN_BOARD_AGENT, default owner, must be a roster member); its kanban tools stay off"
  fi
fi
if [ "$ZEN_BUILT" = 1 ] && [ -s /etc/secondbrain/zen-serve.env ]; then
  install -d /etc/systemd/system/zen-agent-serve.service.d
  printf '[Service]\nEnvironmentFile=/etc/secondbrain/zen-serve.env\n' > /etc/systemd/system/zen-agent-serve.service.d/board-token.conf
  systemctl daemon-reload
fi
[ "$ZEN_BUILT" = 1 ] && systemctl enable --now zen-agent-serve >/dev/null
for t in "${TIMERS[@]}"; do systemctl enable --now "$t" >/dev/null; done
systemctl reload-or-restart caddy

if grep -qE '^AUTH_PASSWORD_HASH=.+' /etc/secondbrain/env && grep -qE '^AUTH_TOTP_SECRET=.+' /etc/secondbrain/env; then
  systemctl restart secondbrain
  if systemctl is-active --quiet secondbrain && health_ok; then
    echo "✓ secondbrain running"
  else
    echo "✗ secondbrain did not come up"
    journalctl -u secondbrain -n 30 --no-pager
    if rollback; then exit 3; fi
    exit 4
  fi
else
  echo "! /etc/secondbrain/env has no login yet — the app will refuse to start until it does."
  echo "  Run 'secondbrain auth-setup' on your own machine and paste its output into that file, then:"
  echo "  systemctl restart secondbrain"
fi

# ---- firewall: SSH, and 80/443 for Caddy. 5123 and 5432 stay loopback-only ----
if command -v ufw >/dev/null; then
  ufw allow OpenSSH >/dev/null
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  ufw --force enable >/dev/null
  ufw status
fi
REMOTE

echo "→ done: https://$PUBLIC_HOST"
# Exit codes from a deploy that did not come up:
#   3  rolled back: the previous build is serving again
#   4  not serving: the rollback did not come up either (or there was nothing to go back to)
