#!/bin/sh
# Exercise real MySQL on a private loopback port, without using saved connections.
set -eu
cd "$(dirname "$0")/.."

directory=$(mktemp -d)
container=
cleanup() {
    rm -rf "$directory"
    if [ -n "$container" ]; then docker stop -t 5 "$container" >/dev/null; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export DB_STUDIO_MYSQL_COMMENT_PROBE="$directory/comments.json"
node scripts/verify-mysql-comments.mjs --generate "$DB_STUDIO_MYSQL_COMMENT_PROBE"

MYSQL_ROOT_PASSWORD=$(openssl rand -hex 24)
MYSQL_DATABASE=db_studio_mysql_audit_disposable
export MYSQL_ROOT_PASSWORD MYSQL_DATABASE
container=$(docker run -d --rm --tmpfs /var/lib/mysql --publish 127.0.0.1::3306 \
    -e MYSQL_ROOT_PASSWORD -e MYSQL_ROOT_HOST=% -e MYSQL_DATABASE mysql:8.4)

# The initialization server only uses a Unix socket. Wait for authenticated TCP.
attempt=0
until version=$(docker exec "$container" sh -c \
    'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -h127.0.0.1 -uroot "$MYSQL_DATABASE" -Nse "SELECT VERSION()"' 2>/dev/null); do
    attempt=$((attempt+1))
    if [ "$attempt" -ge 90 ]; then echo 'MySQL startup timed out' >&2; exit 1; fi
    sleep 1
done
address=$(docker port "$container" 3306/tcp)
port=${address#127.0.0.1:}
case "$port" in
    ''|*[!0-9]*) echo 'Expected loopback-only MySQL port' >&2; exit 1 ;;
esac
echo "Testing MySQL $version at $address"

export DB_STUDIO_MYSQL_AUDIT_OUTPUT="$directory"
export DB_STUDIO_MYSQL_AUDIT_HOST=127.0.0.1 DB_STUDIO_MYSQL_AUDIT_PORT="$port"
export DB_STUDIO_MYSQL_AUDIT_DATABASE="$MYSQL_DATABASE"
export DB_STUDIO_MYSQL_AUDIT_USER=root DB_STUDIO_MYSQL_AUDIT_PASSWORD="$MYSQL_ROOT_PASSWORD"
export DB_STUDIO_MYSQL_COMMENT_PORT="$port" DB_STUDIO_MYSQL_COMMENT_PASSWORD="$MYSQL_ROOT_PASSWORD"
export DB_STUDIO_TEST_MYSQL_URL="mysql://root:$MYSQL_ROOT_PASSWORD@$address/$MYSQL_DATABASE"
cargo test --locked --manifest-path src-tauri/Cargo.toml --bin db-studio -- \
    --ignored --test-threads=1 --nocapture integration_tests::mysql_ \
    mysql_audit_tests::mysql_ mysql::tests::comment_ddl_runtime_contract
