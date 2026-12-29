import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPostgresDefaults } from './fixtures/postgres-defaults.mjs';

// Own a fresh loopback-only PostgreSQL 17 cluster. Ignore all inherited PG
// connection settings so this script can never target a user's database.
const pgBin = process.env.PG_BIN || '/opt/homebrew/opt/postgresql@17/bin';
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG')));
const run = (name, args, options = {}) => execFileSync(join(pgBin, name), args, {
  env, encoding: 'utf8', timeout: 30_000, stdio: ['pipe', 'pipe', 'pipe'], ...options,
});
assert.match(run('initdb', ['--version']), /\(PostgreSQL\) 17\./, 'This disposable contract requires PostgreSQL 17');
const directory = mkdtempSync(join(tmpdir(), 'db-studio-create-defaults.'));
const cluster = join(directory, 'cluster');
const log = join(directory, 'postgres.log');
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  try { run('pg_ctl', ['-D', cluster, '-m', 'immediate', '-w', 'stop']); } catch {}
  rmSync(directory, { recursive: true, force: true });
};
const stopForSignal = signal => { cleanup(); process.exit(signal === 'SIGINT' ? 130 : 143); };
process.once('SIGINT', stopForSignal);
process.once('SIGTERM', stopForSignal);

try {
  const socket = createServer();
  await new Promise((done, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', done); });
  const port = socket.address().port;
  await new Promise(done => socket.close(done));
  run('initdb', ['-D', cluster, '--no-locale', '--encoding=UTF8', '-U', 'dbstudio_test', '-A', 'trust']);
  appendFileSync(join(cluster, 'postgresql.conf'), `\nlisten_addresses = '127.0.0.1'\nport = ${port}\nunix_socket_directories = ''\n`);
  run('pg_ctl', ['-D', cluster, '-l', log, '-w', 'start']);
  const psql = sql => run('psql', ['-X', '-w', '-h', '127.0.0.1', '-p', String(port), '-U', 'dbstudio_test', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-A', '-t', '-c', sql], { cwd: root }).trim();
  const json = sql => JSON.parse(psql(sql));
  assert.ok(Number(psql("SELECT current_setting('server_version_num')")) >= 170000);

  await checkPostgresDefaults({
    run:psql, json, saveSql:sql => writeFileSync(join(directory, 'create-table.sql'), sql),
  });
  console.log('PostgreSQL 17 create-table defaults: exact values, Unicode/backslashes, identity and type metadata passed');
} catch (error) {
  try { process.stderr.write(readFileSync(log, 'utf8')); } catch {}
  throw error;
} finally {
  cleanup();
  process.removeListener('SIGINT', stopForSignal);
  process.removeListener('SIGTERM', stopForSignal);
}
