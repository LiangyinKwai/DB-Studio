#!/bin/sh
set -eu
export LC_ALL=C

# Start an isolated Redis TLS server and run the real Rust adapter against it.
# The server listens only on loopback and is removed on exit. No user Redis
# endpoint or credentials are read by this script.
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
MODE=${1:-host}
case "$MODE" in
  host)
    REDIS_SERVER=$(command -v redis-server || true)
    REDIS_CLI=$(command -v redis-cli || true)
    if [ -z "$REDIS_SERVER" ] || [ -z "$REDIS_CLI" ] || ! command -v python3 >/dev/null; then
      echo "Install redis-server, redis-cli and python3, or use sh scripts/verify-redis.sh docker" >&2
      exit 2
    fi
    TLS_PORT=$(python3 - <<'PORT_PY'
import socket
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    print(sock.getsockname()[1])
PORT_PY
)
    ;;
  docker|docker-ui)
    MODE=docker
    command -v docker >/dev/null
    docker image inspect redis:7.4-alpine >/dev/null
    ;;
  *) echo "Usage: sh scripts/verify-redis.sh [host|docker|docker-ui]" >&2; exit 2 ;;
esac

OPENSSL=$(command -v openssl)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/db-studio-redis.XXXXXX")
container=
PIDFILE="$TMP/redis.pid"
LOGFILE="$TMP/redis.log"
CA_KEY="$TMP/ca.key"
CA_CERT="$TMP/ca.crt"
BAD_CA_KEY="$TMP/bad-ca.key"
BAD_CA_CERT="$TMP/bad-ca.crt"
SERVER_KEY="$TMP/server.key"
SERVER_CSR="$TMP/server.csr"
SERVER_CERT="$TMP/server.crt"
SERVER_EXT="$TMP/server.ext"

cleanup() {
  if [ -n "$container" ]; then
    docker stop -t 4 "$container" >/dev/null || true
  elif [ "$MODE" = host ] && [ -f "$PIDFILE" ]; then
    "$REDIS_CLI" --tls --cacert "$CA_CERT" -h localhost -p "$TLS_PORT" shutdown nosave >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

server_log() {
  if [ "$MODE" = docker ]; then docker logs --tail 30 "$container"; else cat "$LOGFILE"; fi
}

ping_server() {
  if [ "$MODE" = docker ]; then
    docker exec "$container" redis-cli --tls --cacert /data/ca.crt -h localhost -p 6379 ping
  else
    SSL_CERT_FILE="$CA_CERT" "$REDIS_CLI" --tls --cacert "$CA_CERT" -h localhost -p "$TLS_PORT" ping
  fi
}

umask 077
"$OPENSSL" req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 -keyout "$CA_KEY" -out "$CA_CERT" -subj "/CN=DB Studio Redis test CA" >/dev/null 2>&1
"$OPENSSL" req -newkey rsa:2048 -nodes -sha256 -keyout "$SERVER_KEY" -out "$SERVER_CSR" -subj "/CN=localhost" >/dev/null 2>&1
cat >"$SERVER_EXT" <<'EOF'
subjectAltName = DNS:localhost
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
EOF
"$OPENSSL" x509 -req -sha256 -days 1 -in "$SERVER_CSR" -CA "$CA_CERT" -CAkey "$CA_KEY" -CAcreateserial -out "$SERVER_CERT" -extfile "$SERVER_EXT" >/dev/null 2>&1
"$OPENSSL" req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 -keyout "$BAD_CA_KEY" -out "$BAD_CA_CERT" -subj "/CN=DB Studio unrelated CA" >/dev/null 2>&1

if [ "$MODE" = docker ]; then
  # Only public certificates and the disposable server key enter the tmpfs.
  # No host directories, CA private keys or persistent volumes are shared.
  container=$(docker run --rm -d --pull=never --user redis --read-only --cap-drop ALL \
    --tmpfs /data:rw,noexec,nosuid,nodev,size=32m,mode=1777 --publish 127.0.0.1::6379 --publish 127.0.0.1::6380 \
    --entrypoint sh redis:7.4-alpine -ec '
      n=0
      until [ -f /data/ready ]; do
        n=$((n+1))
        [ "$n" -lt 300 ] || exit 1
        sleep 0.1
      done
      exec redis-server --port 6380 --tls-port 6379 --save "" --appendonly no \
        --tls-cert-file /data/server.crt --tls-key-file /data/server.key \
        --tls-ca-cert-file /data/ca.crt --tls-auth-clients no
    ')
  TLS_PORT=$(docker port "$container" 6379/tcp | sed -n 's/^127\.0\.0\.1://p')
  plain=$(docker port "$container" 6380/tcp | sed -n 's/^127\.0\.0\.1://p')
  case "$plain" in ''|*[!0-9]*) exit 1 ;; esac
  case "$TLS_PORT" in ''|*[!0-9]*) exit 1 ;; esac
  export DB_STUDIO_TEST_REDIS_PORT="$plain" DB_STUDIO_REDIS_CREATE_PORT="$plain"
  for file in ca.crt server.crt server.key; do
    docker exec -i "$container" sh -ec 'umask 077; cat > "/data/$1"' _ "$file" <"$TMP/$file"
  done
  docker exec "$container" touch /data/ready
else
  "$REDIS_SERVER" --bind 127.0.0.1 --port 0 --tls-port "$TLS_PORT" --tls-cert-file "$SERVER_CERT" --tls-key-file "$SERVER_KEY" --tls-ca-cert-file "$CA_CERT" --tls-auth-clients no --save "" --appendonly no --dir "$TMP" --dbfilename dump.rdb --pidfile "$PIDFILE" --logfile "$LOGFILE" --daemonize yes
fi

ready=false
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  if ping_server 2>/dev/null | grep -q '^PONG$'; then
    ready=true
    break
  fi
  sleep 0.1
done
if [ "$ready" != true ]; then
  echo "Redis TLS server did not become ready" >&2
  server_log >&2 || true
  exit 1
fi

echo "Redis TLS server ready on localhost:$TLS_PORT"
echo "Running Rust adapter contract (trusted TLS, hostname/CA rejection, SCAN/string/hash/edit/rename/delete)…"
set +e
LC_ALL=C DB_STUDIO_REDIS_TLS_PORT="$TLS_PORT" DB_STUDIO_REDIS_CA_FILE="$CA_CERT" DB_STUDIO_REDIS_BAD_CA_FILE="$BAD_CA_CERT" SSL_CERT_FILE="$CA_CERT" cargo test --locked --manifest-path "$ROOT/src-tauri/Cargo.toml" --test redis_runtime redis_runtime_contract -- --ignored --nocapture
STATUS=$?
set -e
if [ "$STATUS" -eq 0 ]; then
  if [ "$MODE" = docker ]; then
    # The console contract verifies server-side client counts. Keep these
    # cases serial and on the same disposable instance as the TLS checks.
    cargo test --locked --manifest-path "$ROOT/src-tauri/Cargo.toml" --bin db-studio \
      -- --ignored --exact --test-threads=1 \
      integration_tests::disconnect_clears_redis_console_runtime_contract \
      redis_console_tests::redis_console_release_runtime_contract \
      redis_adapter::tests::live_roundtrip_reads_scan_and_hash_values
    cargo test --locked --manifest-path "$ROOT/src-tauri/Cargo.toml" --test redis_runtime \
      redis_create_runtime_contract -- --ignored --exact --test-threads=1
    if [ "$1" = docker-ui ]; then
      cd "$ROOT"
      cargo build --locked --manifest-path src-tauri/Cargo.toml --example redis_ux_bridge
      DB_STUDIO_REDIS_TEST_HOST=127.0.0.1 node scripts/verify-redis-types-live.mjs
    fi
  fi
  echo "Redis runtime verification passed"
else
  echo "Redis runtime verification failed (status $STATUS)" >&2
  server_log >&2 || true
fi
exit "$STATUS"
