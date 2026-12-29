#!/bin/sh
# Real TLS on a throwaway loopback server. Private keys live exclusively on
# tmpfs in Docker. Only the two public test CAs are copied to the host.
set -eu
cd "$(dirname "$0")/.."
case "${1:-native}" in
  native|all|ui|docker-ai|workload|lifetime|endurance) task=${1:-native} ;;
  *) echo 'Usage: verify-postgres-tls.sh [native|all|ui|docker-ai|workload|lifetime|endurance]' >&2; exit 2 ;;
esac
# Optional real server translations for position-based spelling tests.
export KEYBAY_PG_MESSAGES=${KEYBAY_PG_MESSAGES:-C}
case "$KEYBAY_PG_MESSAGES" in
  C|fr_FR|de_DE|zh_CN) ;;
  *) echo 'Unsupported fixture language' >&2; exit 2 ;;
esac
scratch=$(mktemp -d)
container=
stop_server() {
  if [ -n "$container" ]; then
    docker stop -t 5 "$container" >/dev/null || true
    container=
  fi
}
trap 'stop_server; rm -f "$scratch/root.pem" "$scratch/other.pem" "$scratch/structure.sql"; rmdir "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

for major in ${KEYBAY_TEST_PG_VERSIONS:-17 18}; do
  case "$major" in
    14|15|16|17) data=/var/lib/postgresql/data ;;
    18|19) data=/var/lib/postgresql ;;
    *) echo 'Unsupported fixture version' >&2; exit 2 ;;
  esac
  POSTGRES_PASSWORD=$(openssl rand -hex 24)
  POSTGRES_DB=kb_trial_$(openssl rand -hex 8)
  export POSTGRES_PASSWORD POSTGRES_DB POSTGRES_USER=dbstudio_test
  container=$(docker run --rm -d --tmpfs "$data" --tmpfs /kb-certs:rw,noexec,nosuid,nodev,size=2m \
    -e POSTGRES_USER -e POSTGRES_PASSWORD -e POSTGRES_DB -e KEYBAY_PG_MESSAGES -e "POSTGRES_INITDB_ARGS=--encoding=UTF8 --locale=C" \
    --publish 127.0.0.1::5432 "postgres:$major" sh -ec '
      cd /kb-certs
      original_umask=$(umask)
      umask 077
      for name in root other; do
        openssl req -x509 -nodes -newkey rsa:2048 -days 1 -sha256 -subj "/CN=Keybay Test $name" \
          -addext "basicConstraints=critical,CA:TRUE" -keyout "$name.key" -out "$name.pem" 2>/dev/null
      done
      openssl req -new -nodes -newkey rsa:2048 -subj /CN=localhost \
        -out server.csr -keyout server.key 2>/dev/null
      printf "%s\n" "subjectAltName=DNS:localhost" "extendedKeyUsage=serverAuth" > server.ext
      openssl x509 -req -sha256 -days 1 -in server.csr -CA root.pem -CAkey root.key \
        -CAcreateserial -extfile server.ext -out server.pem 2>/dev/null
      chown postgres:postgres server.key server.pem
      umask "$original_umask"
      cd /
      messages=C
      if [ "$KEYBAY_PG_MESSAGES" != C ]; then
        messages="$KEYBAY_PG_MESSAGES.UTF-8"
        localedef -i "$KEYBAY_PG_MESSAGES" -f UTF-8 "$messages"
      fi
      exec docker-entrypoint.sh postgres -c "lc_messages=$messages" -c ssl=on -c ssl_cert_file=/kb-certs/server.pem -c ssl_key_file=/kb-certs/server.key
    ')
  attempt=0
  until docker exec "$container" pg_isready -q -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" 2>/dev/null; do
    if ! docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null | grep -q true; then
      echo 'PostgreSQL TLS fixture exited before accepting connections' >&2
      exit 1
    fi
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 40 ]; then echo 'PostgreSQL TLS startup timed out' >&2; exit 1; fi
    sleep 1
  done
  docker exec "$container" cat /kb-certs/root.pem > "$scratch/root.pem"
  docker exec "$container" cat /kb-certs/other.pem > "$scratch/other.pem"
  address=$(docker port "$container" 5432/tcp)
  port=${address#127.0.0.1:}
  case "$port" in ''|*[!0-9]*) echo 'Expected loopback-only port' >&2; exit 1;; esac
  export DB_STUDIO_TEST_PGHOST=localhost DB_STUDIO_TEST_PGPORT="$port"
  export DB_STUDIO_TEST_PGUSER="$POSTGRES_USER" DB_STUDIO_TEST_PGDATABASE="$POSTGRES_DB"
  export DB_STUDIO_TEST_PGPASSWORD="$POSTGRES_PASSWORD" DB_STUDIO_TEST_PGCA="$scratch/root.pem"
  export DB_STUDIO_TEST_PGBADCA="$scratch/other.pem"
  export KEYBAY_FIXTURE_ENGINE=postgres KEYBAY_FIXTURE_PORT="$port" KEYBAY_PG_MAJOR="$major"
  echo "Testing PostgreSQL $major with certificate and host verification ($KEYBAY_PG_MESSAGES)"
  if [ "$task" = native ] || [ "$task" = all ]; then
    cargo test --locked --manifest-path src-tauri/Cargo.toml --bin db-studio \
      postgres_connection::tests::tls_transport -- --ignored --exact --nocapture
    cargo test --locked --manifest-path src-tauri/Cargo.toml --bin db-studio \
      postgres_preview::tests::live_preview -- --ignored --exact --nocapture
    node scripts/generate-structure-probe.mjs "$scratch/structure.sql"
    export DB_STUDIO_TEST_STRUCTURE_SQL="$scratch/structure.sql"
    cargo test --locked --manifest-path src-tauri/Cargo.toml --bin db-studio \
      integration_tests::postgres_ -- --ignored --nocapture
  fi
  case "$task" in
    workload|lifetime|endurance)
      cargo test --locked --manifest-path src-tauri/Cargo.toml --bin db-studio \
        "postgres_preview::tests::workload::$task" -- --ignored --exact --nocapture ;;
    ui|docker-ai|all) node scripts/verify-docker-ai.mjs "$task" ;;
  esac
  stop_server
done
