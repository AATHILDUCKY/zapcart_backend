#!/usr/bin/env bash
# One-command deploy for the Zapcart backend on Linux.
# Installs dependencies, prepares PostgreSQL from .env, runs migrations + seed,
# builds the NestJS app and starts it with PM2.

set -Eeuo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"

APP_NAME="zapcart-backend"
LOG_DIR="$APP_DIR/logs"
ENV_FILE="$APP_DIR/.env"
EXAMPLE_ENV="$APP_DIR/.env.example"
ECOSYSTEM_FILE="$APP_DIR/ecosystem.config.cjs"
PM2_HOME="${PM2_HOME:-$HOME/.pm2}"

log()  { printf '\n\033[1;34m[deploy]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[deploy] WARN:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[deploy] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }
trap 'die "Failed at line $LINENO. Check the output above."' ERR

# ---------------------------------------------------------------- privileges
if command -v sudo >/dev/null 2>&1; then
  SUDO="sudo"
elif [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
  SUDO=""
else
  die "Run this script as root or install sudo."
fi

as_postgres() {
  if [[ -n "$SUDO" ]]; then
    $SUDO -u postgres "$@"
  elif command -v runuser >/dev/null 2>&1; then
    runuser -u postgres -- "$@"
  else
    su -s /bin/bash postgres -c '"$0" "$@"' -- "$@"
  fi
}

if [[ ! -f "$ENV_FILE" ]]; then
  if [[ -f "$EXAMPLE_ENV" ]]; then
    cp "$EXAMPLE_ENV" "$ENV_FILE"
    die "Created $ENV_FILE from .env.example. Fill in real secrets (DATABASE_URL, JWT secrets, ADMIN_*), then re-run ./deploy.sh"
  fi
  die "Missing $ENV_FILE. Create it from .env.example first."
fi

# ---------------------------------------------------------------- OS packages
PACKAGE_MANAGER=""
if command -v apt-get >/dev/null 2>&1; then
  PACKAGE_MANAGER="apt"
elif command -v dnf >/dev/null 2>&1; then
  PACKAGE_MANAGER="dnf"
elif command -v yum >/dev/null 2>&1; then
  PACKAGE_MANAGER="yum"
else
  die "Unsupported Linux distribution. Install Node.js 20+, PostgreSQL 16+, Redis and pgvector manually."
fi

apt_install() {
  DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y "$@"
}

install_base_packages() {
  log "Installing system dependencies ($PACKAGE_MANAGER)"
  if [[ "$PACKAGE_MANAGER" == "apt" ]]; then
    $SUDO apt-get update -y
    apt_install ca-certificates curl git build-essential python3 make g++ \
      postgresql postgresql-contrib redis-server
  else
    $SUDO "$PACKAGE_MANAGER" install -y ca-certificates curl git gcc gcc-c++ make python3 \
      postgresql-server postgresql-contrib postgresql-devel redis
  fi
}

node_major() {
  if command -v node >/dev/null 2>&1; then
    node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0
  else
    echo 0
  fi
}

install_node() {
  local major
  major="$(node_major)"
  if [[ "$major" -ge 20 ]]; then
    log "Node.js $(node -v) already installed"
    return
  fi
  log "Installing Node.js 20 LTS"
  if [[ "$PACKAGE_MANAGER" == "apt" ]]; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | $SUDO bash -
    apt_install nodejs
  else
    curl -fsSL https://rpm.nodesource.com/setup_20.x | $SUDO bash -
    $SUDO "$PACKAGE_MANAGER" install -y nodejs
  fi
  [[ "$(node_major)" -ge 20 ]] || die "Node.js 20+ installation failed."
}

start_services() {
  log "Starting PostgreSQL and Redis"
  if command -v systemctl >/dev/null 2>&1; then
    $SUDO systemctl enable --now postgresql >/dev/null 2>&1 || $SUDO systemctl restart postgresql
    $SUDO systemctl enable --now redis-server >/dev/null 2>&1 \
      || $SUDO systemctl enable --now redis >/dev/null 2>&1 \
      || $SUDO systemctl restart redis-server >/dev/null 2>&1 \
      || $SUDO systemctl restart redis >/dev/null 2>&1 || true
  else
    $SUDO service postgresql start || true
    $SUDO service redis-server start || $SUDO service redis start || true
  fi
}

pg_config_bin() {
  if command -v pg_config >/dev/null 2>&1; then
    command -v pg_config
  elif [[ -n "${PG_MAJOR:-}" && -x "/usr/lib/postgresql/$PG_MAJOR/bin/pg_config" ]]; then
    echo "/usr/lib/postgresql/$PG_MAJOR/bin/pg_config"
  elif [[ -n "${PG_MAJOR:-}" && -x "/usr/pgsql-$PG_MAJOR/bin/pg_config" ]]; then
    echo "/usr/pgsql-$PG_MAJOR/bin/pg_config"
  else
    echo ""
  fi
}

install_pgvector() {
  local available
  available="$(as_postgres psql -tAc "SELECT 1 FROM pg_available_extensions WHERE name='vector'" 2>/dev/null || true)"
  if [[ "$available" == "1" ]]; then
    log "pgvector extension is already available"
    return
  fi

  if [[ "$PACKAGE_MANAGER" == "apt" ]]; then
    log "Installing pgvector for PostgreSQL $PG_MAJOR"
    if ! apt_install "postgresql-${PG_MAJOR}-pgvector" >/dev/null 2>&1; then
      apt_install "postgresql-server-dev-${PG_MAJOR}"
      build_pgvector
    fi
  else
    log "Installing pgvector build dependency"
    $SUDO "$PACKAGE_MANAGER" install -y "postgresql${PG_MAJOR}-devel" >/dev/null 2>&1 \
      || $SUDO "$PACKAGE_MANAGER" install -y postgresql-devel
    build_pgvector
  fi
}

build_pgvector() {
  local tmp pg_config
  pg_config="$(pg_config_bin)"
  [[ -n "$pg_config" ]] || die "pg_config not found; cannot build pgvector."
  tmp="$(mktemp -d)"
  log "Building pgvector from source"
  git clone --depth 1 --branch v0.8.0 https://github.com/pgvector/pgvector.git "$tmp/pgvector"
  make -C "$tmp/pgvector" PG_CONFIG="$pg_config"
  $SUDO make -C "$tmp/pgvector" PG_CONFIG="$pg_config" install
  rm -rf "$tmp"
}

install_base_packages
install_node
start_services

PG_MAJOR="$(psql --version | grep -oE '[0-9]+' | head -1 || true)"
[[ -n "$PG_MAJOR" ]] || die "Could not determine PostgreSQL version."
log "PostgreSQL major version: $PG_MAJOR"
install_pgvector

# ---------------------------------------------------------------- DATABASE_URL
log "Reading DATABASE_URL from .env"
eval "$(node - <<'NODE'
const fs = require('fs');
const lines = fs.readFileSync('.env', 'utf8').split(/\r?\n/);
const env = {};
for (const line of lines) {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
  if (!m) continue;
  let v = m[2].trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1).replace(/\\n/g, '\n').replace(/\\r/g, '\r');
  } else {
    v = v.replace(/\s+#.*$/, '');
  }
  env[m[1]] = v;
}
if (!env.DATABASE_URL) {
  console.error('DATABASE_URL is missing from .env');
  process.exit(1);
}
let u;
try { u = new URL(env.DATABASE_URL); } catch {
  console.error('DATABASE_URL is not a valid URL');
  process.exit(1);
}
const host = u.hostname || 'localhost';
const port = u.port || '5432';
const db = decodeURIComponent(u.pathname.replace(/^\//, ''));
const user = decodeURIComponent(u.username);
const pass = decodeURIComponent(u.password);
if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(user)) {
  console.error('DATABASE_URL username must match [A-Za-z_][A-Za-z0-9_]*');
  process.exit(1);
}
if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(db)) {
  console.error('DATABASE_URL database name must match [A-Za-z_][A-Za-z0-9_]*');
  process.exit(1);
}
const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const sql = (s) => String(s).replace(/'/g, "''");
console.log(`DB_HOST=${q(host)}`);
console.log(`DB_PORT=${q(port)}`);
console.log(`DB_NAME=${q(db)}`);
console.log(`DB_USER=${q(user)}`);
console.log(`DB_PASS=${q(pass)}`);
console.log(`DB_PASS_SQL=${q(sql(pass))}`);
console.log(`DB_PORT_SQL=${q(sql(port))}`);
console.log(`DB_NAME_SQL=${q(sql(db))}`);
console.log(`DB_USER_SQL=${q(sql(user))}`);
NODE
)"

# Load remaining runtime values for PM2 / health check.
eval "$(node - <<'NODE'
const fs = require('fs');
const lines = fs.readFileSync('.env', 'utf8').split(/\r?\n/);
const env = {};
for (const line of lines) {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
  if (!m) continue;
  let v = m[2].trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1);
  } else {
    v = v.replace(/\s+#.*$/, '');
  }
  env[m[1]] = v;
}
const q = (s) => "'" + String(s || '').replace(/'/g, "'\\''") + "'";
for (const [k, def] of [['HOST', '127.0.0.1'], ['PORT', '5000'], ['ADMIN_USERNAME', ''], ['ADMIN_EMAIL', '']]) {
  console.log(`ENV_${k}=${q(env[k] || def)}`);
}
console.log(`DB_USER_RAW=${q(env.DATABASE_URL ? new URL(env.DATABASE_URL).username : '')}`);
NODE
)"

is_local_db() {
  case "$DB_HOST" in
    localhost|127.0.0.1|::1|"") return 0 ;;
    *) return 1 ;;
  esac
}

# ---------------------------------------------------------------- PostgreSQL
if is_local_db; then
  log "Creating PostgreSQL role and database (if missing)"
  # Wait for PostgreSQL to accept connections.
  for _ in $(seq 1 30); do
    as_postgres psql -tAc 'SELECT 1' >/dev/null 2>&1 && break
    sleep 1
  done
  as_postgres psql -tAc 'SELECT 1' >/dev/null 2>&1 || die "PostgreSQL is not accepting connections."

  ROLE_EXISTS="$(as_postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='$DB_USER_SQL'" | tr -d '[:space:]')"
  if [[ "$ROLE_EXISTS" == "1" ]]; then
    as_postgres psql -v ON_ERROR_STOP=1 -c "ALTER ROLE \"$DB_USER\" WITH LOGIN PASSWORD '$DB_PASS_SQL';"
  else
    as_postgres psql -v ON_ERROR_STOP=1 -c "CREATE ROLE \"$DB_USER\" WITH LOGIN PASSWORD '$DB_PASS_SQL';"
  fi

  DB_EXISTS="$(as_postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='$DB_NAME_SQL'" | tr -d '[:space:]')"
  if [[ "$DB_EXISTS" != "1" ]]; then
    as_postgres createdb -O "$DB_USER" "$DB_NAME"
  else
    as_postgres psql -v ON_ERROR_STOP=1 -c "ALTER DATABASE \"$DB_NAME\" OWNER TO \"$DB_USER\";"
  fi

  as_postgres psql -v ON_ERROR_STOP=1 -d "$DB_NAME" \
    -c "GRANT ALL PRIVILEGES ON DATABASE \"$DB_NAME\" TO \"$DB_USER\";" \
    -c "ALTER SCHEMA public OWNER TO \"$DB_USER\";" \
    -c "GRANT ALL ON SCHEMA public TO \"$DB_USER\";" \
    -c "CREATE EXTENSION IF NOT EXISTS vector;" \
    -c "CREATE EXTENSION IF NOT EXISTS pg_trgm;"
else
  log "Remote database host '$DB_HOST' detected; skipping local PostgreSQL setup"
  warn "Make sure the pgvector and pg_trgm extensions are enabled on the remote database."
fi

# ---------------------------------------------------------------- application
log "Installing Node.js dependencies"
# Include dev dependencies: Nest CLI, Prisma, ts-node (seed) and PM2 are needed.
if [[ -f package-lock.json ]]; then
  npm ci --include=dev
else
  npm install --include=dev
fi

log "Generating Prisma client"
./node_modules/.bin/prisma generate

if [[ "${SKIP_MIGRATIONS:-0}" != "1" ]]; then
  log "Running database migrations"
  npm run prisma:migrate
fi

if [[ "${SKIP_SEED:-0}" != "1" ]]; then
  if [[ -z "$ENV_ADMIN_USERNAME" || -z "$ENV_ADMIN_EMAIL" ]]; then
    warn "ADMIN_USERNAME / ADMIN_EMAIL are not set in .env; seed will use its defaults or fail."
  fi
  log "Seeding admin user and sample data"
  npm run prisma:seed
fi

log "Building backend"
NODE_ENV=production npm run build

# ---------------------------------------------------------------- PM2
log "Starting backend with PM2"
mkdir -p "$LOG_DIR"
PM2="$APP_DIR/node_modules/.bin/pm2"
[[ -x "$PM2" ]] || die "PM2 binary not found at $PM2"
[[ -f "$ECOSYSTEM_FILE" ]] || die "PM2 config not found at $ECOSYSTEM_FILE"

export PM2_HOME
export PM2_MAX_MEMORY="${PM2_MAX_MEMORY:-700M}"

# startOrRestart keeps the ecosystem config as the source of truth and applies
# updated environment variables without creating duplicate PM2 processes.
"$PM2" startOrRestart "$ECOSYSTEM_FILE" --update-env
"$PM2" save --force >/dev/null 2>&1 || true

# Best-effort boot startup registration (systemd). Never fail deployment here.
if command -v systemctl >/dev/null 2>&1 && [[ "${SKIP_PM2_STARTUP:-0}" != "1" ]]; then
  STARTUP_USER="${SUDO_USER:-${USER:-$(id -un)}}"
  STARTUP_HOME="$(getent passwd "$STARTUP_USER" 2>/dev/null | cut -d: -f6 || true)"
  [[ -z "$STARTUP_HOME" ]] && STARTUP_HOME="$HOME"
  if [[ -n "$SUDO" ]]; then
    $SUDO env PATH="$PATH" PM2_HOME="$PM2_HOME" \
      "$PM2" startup systemd -u "$STARTUP_USER" --hp "$STARTUP_HOME" >/dev/null 2>&1 || true
  else
    "$PM2" startup systemd -u "$STARTUP_USER" --hp "$STARTUP_HOME" >/dev/null 2>&1 || true
  fi
fi

# ---------------------------------------------------------------- health check
HEALTH_HOST="$ENV_HOST"
[[ "$HEALTH_HOST" == "0.0.0.0" || "$HEALTH_HOST" == "::" ]] && HEALTH_HOST="127.0.0.1"
HEALTH_URL="http://${HEALTH_HOST}:${ENV_PORT}/api/health"
log "Waiting for backend health check at $HEALTH_URL"
HEALTHY=0
for _ in $(seq 1 30); do
  if curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
  sleep 2
done

if [[ "$HEALTHY" == "1" ]]; then
  log "Deployment complete. Backend is healthy."
else
  warn "Backend did not respond at $HEALTH_URL yet. Check logs:"
  warn "  $PM2 logs $APP_NAME"
fi

cat <<EOF

------------------------------------------------------------
Zapcart backend deployed
  App:        $APP_NAME (PM2)
  Directory:  $APP_DIR
  API:        http://${HEALTH_HOST}:${ENV_PORT}/api
  Admin user: ${ENV_ADMIN_USERNAME:-<from seed default>}
  Admin email:${ENV_ADMIN_EMAIL:-<from seed default>}
  Database:   ${DB_USER}@${DB_HOST}:${DB_PORT}/${DB_NAME}
  PM2 config: $ECOSYSTEM_FILE (max memory $PM2_MAX_MEMORY)
  Logs:       $LOG_DIR/backend-out.log
  PM2 status: $PM2 status
  PM2 logs:   $PM2 logs $APP_NAME
  Update:     ./update-production.sh   (git pull + deps + migrate + build + restart)
  Redeploy:   SKIP_MIGRATIONS=1 SKIP_SEED=1 ./deploy.sh
------------------------------------------------------------
EOF
