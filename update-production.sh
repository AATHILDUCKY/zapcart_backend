#!/usr/bin/env bash
# Safe production update for the Zapcart backend.
# Pulls origin main, syncs dependencies, applies Prisma migrations, rebuilds and
# restarts PM2, then verifies /api/health.
#
# Run as the same user that owns the deployment / PM2 process.
# Optional flags via environment:
#   SKIP_PULL=1 FORCE_INSTALL=1 SKIP_MIGRATIONS=1 RUN_SEED=1
#   SKIP_BUILD=1 SKIP_RESTART=1 SKIP_HEALTHCHECK=1
#   ALLOW_DIRTY=1 PM2_HOME=/path/.pm2

set -Eeuo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"

APP_NAME="zapcart-backend"
BRANCH="main"
ENV_FILE="$APP_DIR/.env"
ECOSYSTEM_FILE="$APP_DIR/ecosystem.config.cjs"
LOG_DIR="$APP_DIR/logs"
LOCK_DIR="$LOG_DIR/.update-production.lock"
DEPS_HASH_FILE="$APP_DIR/node_modules/.zapcart-deps.sha256"

log()  { printf '\n\033[1;34m[update]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[update] ✓\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[update] WARN:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[update] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }
cleanup() { rmdir "$LOCK_DIR" 2>/dev/null || true; }
trap cleanup EXIT
trap 'die "Failed at line $LINENO. Check the output above."' ERR

# ---------------------------------------------------------------- preflight
command -v git >/dev/null 2>&1 || die "git is required."
command -v node >/dev/null 2>&1 || die "Node.js is required."
command -v npm >/dev/null 2>&1 || die "npm is required."
[[ -d "$APP_DIR/.git" ]] || die "$APP_DIR is not a git repository."
[[ -f "$ECOSYSTEM_FILE" ]] || die "PM2 config not found: $ECOSYSTEM_FILE"

mkdir -p "$LOG_DIR"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  die "Another update is already running (lock: $LOCK_DIR). Remove it if the previous run crashed."
fi

if [[ "${ALLOW_DIRTY:-0}" != "1" ]]; then
  DIRTY="$(git status --porcelain --untracked-files=normal)"
  [[ -z "$DIRTY" ]] || die "Working tree has local changes. Commit/stash them or re-run with ALLOW_DIRTY=1."
fi

CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
[[ "$CURRENT_BRANCH" == "$BRANCH" ]] || die "Expected branch '$BRANCH' but current branch is '$CURRENT_BRANCH'."

# ---------------------------------------------------------------- pull
BEFORE="$(git rev-parse --short HEAD)"
if [[ "${SKIP_PULL:-0}" == "1" ]]; then
  warn "SKIP_PULL=1 — skipping git pull."
else
  log "Pulling latest origin/$BRANCH"
  git pull --ff-only origin "$BRANCH"
fi
AFTER="$(git rev-parse --short HEAD)"
if [[ "$BEFORE" == "$AFTER" ]]; then
  ok "Repository is up to date at $AFTER"
else
  ok "Updated $BEFORE -> $AFTER"
fi

[[ -f "$ENV_FILE" ]] || die "Missing $ENV_FILE. Create it from .env.example first."

# Read HOST/PORT from .env without sourcing arbitrary shell code.
eval "$(node - <<'NODE'
const fs = require('fs');
const env = {};
for (const line of fs.readFileSync('.env', 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
  if (!m) continue;
  let v = m[2];
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1);
  } else {
    v = v.replace(/\s+#.*$/, '');
  }
  env[m[1]] = v;
}
const q = (s) => "'" + String(s || '').replace(/'/g, "'\\''") + "'";
for (const [key, fallback] of [['HOST', '127.0.0.1'], ['PORT', '5000'], ['PM2_MAX_MEMORY', '700M']]) {
  console.log(`ENV_${key}=${q(env[key] || fallback)}`);
}
NODE
)"

# ---------------------------------------------------------------- dependencies
if [[ "${SKIP_INSTALL:-0}" == "1" ]]; then
  warn "SKIP_INSTALL=1 — skipping dependency install."
else
  if [[ -f package-lock.json ]]; then
    DEPS_SOURCE="package-lock.json"
  else
    DEPS_SOURCE="package.json"
  fi
  DEPS_HASH="$(node -e "const c=require('crypto'),f=require('fs');process.stdout.write(c.createHash('sha256').update(f.readFileSync(process.argv[1])).digest('hex'))" "$DEPS_SOURCE")"
  STORED_HASH="$(cat "$DEPS_HASH_FILE" 2>/dev/null || true)"
  if [[ "${FORCE_INSTALL:-0}" != "1" && -d node_modules && "$STORED_HASH" == "$DEPS_HASH" ]]; then
    ok "Dependencies unchanged — skipping npm ci"
  else
    log "Installing Node.js dependencies ($DEPS_SOURCE changed or node_modules missing)"
    if [[ -f package-lock.json ]]; then
      npm ci --include=dev --no-audit --no-fund
    else
      npm install --include=dev --no-audit --no-fund
    fi
    printf '%s\n' "$DEPS_HASH" > "$DEPS_HASH_FILE"
  fi
fi

# ---------------------------------------------------------------- prisma + build
log "Generating Prisma client"
./node_modules/.bin/prisma generate

if [[ "${SKIP_MIGRATIONS:-0}" == "1" ]]; then
  warn "SKIP_MIGRATIONS=1 — skipping database migrations."
else
  log "Applying database migrations"
  npm run prisma:migrate
fi

if [[ "${RUN_SEED:-0}" == "1" ]]; then
  log "Seeding database (RUN_SEED=1)"
  npm run prisma:seed
else
  ok "Skipping seed (set RUN_SEED=1 to run it)"
fi

if [[ "${SKIP_BUILD:-0}" == "1" ]]; then
  warn "SKIP_BUILD=1 — skipping NestJS build."
else
  log "Building NestJS backend"
  NODE_ENV=production npm run build
fi

# ---------------------------------------------------------------- PM2 restart
if [[ "${SKIP_RESTART:-0}" == "1" ]]; then
  warn "SKIP_RESTART=1 — skipping PM2 restart."
else
  PM2_BIN="$APP_DIR/node_modules/.bin/pm2"
  if [[ ! -x "$PM2_BIN" ]]; then
    PM2_BIN="$(command -v pm2 || true)"
  fi
  [[ -n "$PM2_BIN" ]] || die "PM2 not found. Install dependencies or install pm2 globally."
  export PM2_HOME="${PM2_HOME:-$HOME/.pm2}"
  export PM2_MAX_MEMORY="${PM2_MAX_MEMORY:-$ENV_PM2_MAX_MEMORY}"

  log "Restarting $APP_NAME with PM2"
  "$PM2_BIN" startOrRestart "$ECOSYSTEM_FILE" --update-env
  "$PM2_BIN" save --force >/dev/null 2>&1 || true
fi

# ---------------------------------------------------------------- health check
HEALTH_HOST="$ENV_HOST"
[[ "$HEALTH_HOST" == "0.0.0.0" || "$HEALTH_HOST" == "::" ]] && HEALTH_HOST="127.0.0.1"
HEALTH_URL="http://${HEALTH_HOST}:${ENV_PORT}/api/health"
if [[ "${SKIP_HEALTHCHECK:-0}" == "1" ]]; then
  warn "SKIP_HEALTHCHECK=1 — skipping /api/health check."
else
  if command -v curl >/dev/null 2>&1; then
    log "Waiting for health check at $HEALTH_URL"
    HEALTHY=0
    for _ in $(seq 1 30); do
      if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then
        HEALTHY=1
        break
      fi
      sleep 2
    done
    if [[ "$HEALTHY" == "1" ]]; then
      ok "Backend is healthy at $HEALTH_URL"
    else
      die "Backend did not become healthy at $HEALTH_URL. Check: ${PM2_BIN:-pm2} logs $APP_NAME"
    fi
  else
    warn "curl not found — skipping health check."
  fi
fi

printf '\n'
ok "Production update complete ($BEFORE -> $AFTER)"
printf '  API:   http://%s:%s/api\n' "$HEALTH_HOST" "$ENV_PORT"
printf '  Logs:  %s/backend-out.log\n' "$LOG_DIR"
printf '  PM2:   %s status\n' "${PM2_BIN:-pm2}"

