#!/bin/sh
# Run against a new server with ephemeral storage and a random loopback port.
set -eu
cd "$(dirname "$0")/.."
KEYBAY_MARIADB_PASSWORD=$(openssl rand -hex 20)
export KEYBAY_MARIADB_PASSWORD
container=$(docker run -d --rm --tmpfs /var/lib/mysql --publish 127.0.0.1::3306 \
    -e MARIADB_RANDOM_ROOT_PASSWORD=1 -e MARIADB_DATABASE=keybay_test \
    -e MARIADB_USER=keybay -e MARIADB_PASSWORD="$KEYBAY_MARIADB_PASSWORD" mariadb:11.4)
trap 'docker stop -t 5 "$container" >/dev/null' EXIT
attempt=0
until docker exec "$container" healthcheck.sh --connect --innodb_initialized >/dev/null 2>&1; do
    attempt=$((attempt+1))
    if [ "$attempt" -ge 60 ]; then echo 'MariaDB startup timed out' >&2; exit 1; fi
    sleep 1
done
KEYBAY_MARIADB_PORT=$(docker port "$container" 3306/tcp | cut -d: -f2)
export KEYBAY_MARIADB_PORT
cargo test --locked --manifest-path src-tauri/Cargo.toml --bin db-studio mariadb_connection_catalog_and_sql -- --ignored
