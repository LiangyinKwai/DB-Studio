#!/bin/sh
# Fresh loopback-only source servers. The application's Docker replicas do not
# publish ports. Keep source passwords out of argv, output and user settings.
set -eu
cd "$(dirname "$0")/.."
container=
cleanup() {
    if [ -n "$container" ]; then docker stop -t 5 "$container" >/dev/null || true; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
task=${1:-native}
case "$task" in native|ui|docker-ai|all) ;; *) echo 'Usage: verify-mysql-preview.sh [native|ui|docker-ai|all]' >&2; exit 2;; esac

for engine in ${KEYBAY_TEST_ENGINES:-mysql mariadb}; do
    case "$engine" in
        mysql) image=mysql:8.4; client=mysql; mode=STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION ;;
        mariadb) image=mariadb:11.4; client=mariadb; mode=STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES,NO_ENGINE_SUBSTITUTION ;;
        *) echo "Unsupported fixture engine" >&2; exit 1 ;;
    esac
    MYSQL_PASSWORD=$(openssl rand -hex 24)
    MYSQL_DATABASE=kb_trial_$(openssl rand -hex 8)
    export MYSQL_PASSWORD MYSQL_DATABASE
    container=$(MYSQL_ROOT_PASSWORD=$(openssl rand -hex 24) docker run --rm -d --tmpfs /var/lib/mysql --publish 127.0.0.1::3306 \
        -e MYSQL_ROOT_PASSWORD -e MYSQL_DATABASE -e MYSQL_USER=keybay -e MYSQL_PASSWORD \
        "$image" "--sql-mode=$mode" --local-infile=0 --skip-log-bin)
    attempt=0
    until version=$(docker exec "$container" sh -c \
        'MYSQL_PWD="$MYSQL_PASSWORD" "$1" --protocol=TCP -h127.0.0.1 -ukeybay "$MYSQL_DATABASE" -Nse "SELECT VERSION()"' sh "$client" 2>/dev/null); do
        attempt=$((attempt+1))
        if [ "$attempt" -ge 80 ]; then echo "Source startup timed out" >&2; exit 1; fi
        sleep 1
    done
    address=$(docker port "$container" 3306/tcp)
    port=${address#127.0.0.1:}
    case "$port" in ''|*[!0-9]*) echo 'Expected a loopback-only port' >&2; exit 1;; esac
    export KEYBAY_FIXTURE_ENGINE="$engine" KEYBAY_FIXTURE_PORT="$port"
    echo "Testing isolated preview on $engine $version"
    if [ "$task" = native ] || [ "$task" = all ]; then
        cargo test --locked --manifest-path src-tauri/Cargo.toml --bin db-studio \
          mysql_preview::tests::live_preview -- --ignored --exact --nocapture
    fi
    if [ "$task" != native ]; then
        node scripts/verify-docker-ai.mjs "$task"
    fi
    if [ "$engine" = mysql ] && { [ "$task" = native ] || [ "$task" = all ]; }; then
        # Exercise an account which can read and insert, but cannot see the
        # trigger created by live_preview. Only this disposable container changes.
        docker exec "$container" sh -c '
            export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"
            mysql -uroot <<SQL
CREATE USER "kb_reader"@"%" IDENTIFIED BY "$MYSQL_PASSWORD";
GRANT SELECT, INSERT ON \`$MYSQL_DATABASE\`.* TO "kb_reader"@"%";
SQL
        '
        cargo test --locked --manifest-path src-tauri/Cargo.toml --bin db-studio \
          mysql_preview::tests::limited_account -- --ignored --exact --nocapture
    fi
    cleanup
    container=
done
