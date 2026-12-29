#!/bin/sh
# Only the disposable source listens on a random loopback port. The application
# replica has no network or published ports. Both use memory-only data storage.
set -eu
cd "$(dirname "$0")/.."
task=${1:-native}
case "$task" in
    native|ui|docker-ai|all|catalog|workload|lifetime|endurance) ;;
    *) echo 'Usage: verify-postgres-preview.sh [native|ui|docker-ai|all|catalog|workload|lifetime|endurance]' >&2; exit 2 ;;
esac
container=
scratch=$(mktemp -d)
cleanup() {
    if [ -n "$container" ]; then docker stop -t 5 "$container" >/dev/null || true; fi
}
trap 'cleanup; rm -f "$scratch/structure.sql"; rmdir "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
run_fixture() {
    major=$1
    case "$major" in
        14|15|16|17) data=/var/lib/postgresql/data ;;
        18|19) data=/var/lib/postgresql ;;
        *) echo 'Unsupported fixture version' >&2; exit 1 ;;
    esac
    case "${KEYBAY_PG_LOCALE:-libc}" in
        libc) locale_options='' ;;
        icu) locale_options='--locale-provider=icu --icu-locale=zh-CN' ;;
        builtin) locale_options='--locale-provider=builtin --builtin-locale=C.UTF-8' ;;
        *) echo 'Unsupported fixture locale' >&2; exit 1 ;;
    esac
    POSTGRES_PASSWORD=$(openssl rand -hex 24)
    POSTGRES_DB=kb_trial_$(openssl rand -hex 8)
    export POSTGRES_PASSWORD POSTGRES_DB POSTGRES_USER=dbstudio_test
    container=$(docker run --rm -d --tmpfs "$data" --publish 127.0.0.1::5432 \
        -e POSTGRES_PASSWORD -e POSTGRES_DB -e POSTGRES_USER \
        -e POSTGRES_INITDB_ARGS="--encoding=UTF8 --locale=C $locale_options" "postgres:$major")
    attempt=0
    until version=$(docker exec "$container" sh -c \
        'PGPASSWORD=$POSTGRES_PASSWORD psql -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SHOW server_version"' 2>/dev/null); do
        attempt=$((attempt+1))
        if [ "$attempt" -ge 60 ]; then echo 'PostgreSQL startup timed out' >&2; exit 1; fi
        sleep 1
    done
    address=$(docker port "$container" 5432/tcp)
    port=${address#127.0.0.1:}
    case "$port" in ''|*[!0-9]*) echo 'Expected a loopback-only port' >&2; exit 1;; esac
    export DB_STUDIO_TEST_PGHOST=127.0.0.1 DB_STUDIO_TEST_PGPORT="$port"
    export DB_STUDIO_TEST_PGUSER="$POSTGRES_USER" DB_STUDIO_TEST_PGDATABASE="$POSTGRES_DB"
    export DB_STUDIO_TEST_PGPASSWORD="$POSTGRES_PASSWORD"
    export KEYBAY_PG_MAJOR="$major" KEYBAY_FIXTURE_ENGINE=postgres KEYBAY_FIXTURE_PORT="$port"
    echo "Testing isolated preview on PostgreSQL $version (${KEYBAY_PG_LOCALE:-libc})"
    if [ "$task" = native ] || [ "$task" = all ]; then
        cargo test --locked --manifest-path src-tauri/Cargo.toml --bin db-studio \
          postgres_preview::tests::live_preview -- --ignored --exact --nocapture
    fi
    if [ "$task" = catalog ] || [ "$task" = all ]; then
        node scripts/generate-structure-probe.mjs "$scratch/structure.sql"
        export DB_STUDIO_TEST_STRUCTURE_SQL="$scratch/structure.sql"
        cargo test --locked --manifest-path src-tauri/Cargo.toml --bin db-studio \
          integration_tests::postgres_ -- --ignored --nocapture
    fi
    if [ "$task" = workload ] || [ "$task" = lifetime ] || [ "$task" = endurance ]; then
        cargo test --locked --manifest-path src-tauri/Cargo.toml --bin db-studio \
          "postgres_preview::tests::workload::$task" -- --ignored --exact --nocapture
    fi
    if [ "$task" = ui ] || [ "$task" = docker-ai ] || [ "$task" = all ]; then
        node scripts/verify-docker-ai.mjs "$task"
    fi
    cleanup
    container=
}

for version_number in ${KEYBAY_TEST_PG_VERSIONS:-17 18}; do
    run_fixture "$version_number"
done
