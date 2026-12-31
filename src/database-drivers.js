import { MySQL, MariaSQL, PostgreSQL, SQLite } from '@codemirror/lang-sql';

const names = { postgres: 'PostgreSQL', redis: 'Redis', mysql: 'MySQL', mariadb: 'MariaDB', sqlite: 'SQLite' };
export const driverName = profile => names[profile?.provider || profile?.driver] || names.postgres;
export const isMysqlProtocol = driver => driver === 'mysql' || driver === 'mariadb';
const ports = { postgres: 5432, mysql: 3306, mariadb: 3306, redis: 6379 };
export const defaultPort = driver => ports[driver] ?? null;

// Redrawing TLS or certificate fields must never reset a saved endpoint.
export function portOnDriverChange(current, next, value) {
  if (value && Number(value) !== defaultPort(current)) return value;
  return String(defaultPort(next) ?? '');
}
export const flatCatalog = driver => driver === 'sqlite' || isMysqlProtocol(driver);

// Keep the persisted provider also for editing. The MySQL family shares
// quoting, object actions, result editing and transaction controls.
export function workspaceProfile(profile) {
  return profile.driver === 'mariadb' ? { ...profile, provider: 'mariadb', driver: 'mysql' } : profile;
}

export function sqlDialect(driver) {
  return { mysql: MySQL, mariadb: MariaSQL, sqlite: SQLite }[driver] || PostgreSQL;
}

export function sqliteProfile(id, name, file) {
  return { id, name, driver: 'sqlite', sqlitePath: file, host: '', port: 0, user: '', database: 'main', sslMode: 'disable', tls: false };
}

export function connectionEndpoint(profile) {
  if (profile.driver === 'sqlite') return profile.sqlitePath;
  return profile.host + ':' + profile.port;
}
