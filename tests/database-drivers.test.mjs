import test from 'node:test';
import assert from 'node:assert/strict';
import { MariaSQL, SQLite } from '@codemirror/lang-sql';
import { connectionEndpoint, defaultPort, portOnDriverChange, driverName, flatCatalog, sqlDialect, sqliteProfile, workspaceProfile } from '../src/database-drivers.js';
import { tablePageSql, browseFilterSql } from '../src/browse-filter.js';
import { orderedObjectGroups } from '../src/object-tree.js';
import { buildTableDdl } from '../src/table-ddl.js';
import { encodeDelimited } from '../src/data-transfer.js';
import { formatCellValue } from '../src/result-grid.js';
import { sqlExecutionInfo } from '../src/sql-execution.js';
import { queryStructureObjects } from '../src/sql-catalog.js';

test("the launcher and connection form share network defaults and omit ports for files", () => {
  assert.deepEqual(["postgres", "mysql", "mariadb", "redis", "sqlite"].map(defaultPort),
    [5432, 3306, 3306, 6379, null]);
});

test("switching drivers changes only the old default port and preserves a custom endpoint", () => {
  assert.equal(portOnDriverChange("postgres", "mysql", "5432"), "3306");
  assert.equal(portOnDriverChange("postgres", "redis", "3306"), "3306");
  assert.equal(portOnDriverChange("mysql", "redis", "13306"), "13306");
  assert.equal(portOnDriverChange("redis", "sqlite", "6379"), "");
  assert.equal(portOnDriverChange("sqlite", "mariadb", ""), "3306");
});

test("MariaDB keeps its provider identity and uses MySQL workflows", () => {
  const saved = { driver: "mariadb", host: "db", port: 3306 };
  const profile = workspaceProfile(saved);
  assert.equal(driverName(profile), "MariaDB");
  assert.equal(profile.driver, "mysql");
  assert.equal(profile.provider, saved.driver);
  assert.equal(connectionEndpoint(profile), "db:3306");
  assert.equal(sqlDialect(profile.provider), MariaSQL);
  assert.ok(flatCatalog(profile.driver));
  assert.equal(workspaceProfile(profile), profile);
});

test("SQLite uses main and an explicit path without network settings", () => {
  const profile = sqliteProfile("one", "orders", "/local dir/db.sqlite");
  assert.equal(connectionEndpoint(profile), "/local dir/db.sqlite");
  assert.equal(profile.host, "");
  assert.equal(profile.port, 0);
  assert.ok(!profile.tls && !profile.user);
  assert.equal(profile.database, "main");
  assert.equal(sqlDialect(profile.driver), SQLite);
  assert.deepEqual(orderedObjectGroups([], { driver: profile.driver }).map(([kind]) => kind), ["table", "view"]);
  assert.ok(sqlExecutionInfo("SELECT ';' AS result;", "sqlite").singleRead);
  const object = { name: "Orders", schema: "main", database: "main", kind: "table" };
  assert.deepEqual(queryStructureObjects('SELECT * FROM orders', [object], { ...object, driver: "sqlite" }).referenced, [object]);
});

test("SQLite DDL and exported bytes preserve the original contents", () => {
  const object = { schema: "main", name: "ledger", kind: "table" };
  const ddl = "CREATE TABLE ledger (id INTEGER NOT NULL PRIMARY KEY) STRICT";
  assert.equal(buildTableDdl(object, { ...object, definition: ddl }, "sqlite"), ddl + ";");
  assert.throws(() => buildTableDdl(object, { ...object, name: "other", definition: ddl }, "sqlite"));
  const value = { $dbStudio: "sqlite-binary", hex: "00ff" };
  assert.equal(formatCellValue(value), "0x00ff");
  assert.equal(encodeDelimited({ columns: ["data"], rows: [[value]] }), "data\r\n0x00ff");
});

test("SQLite filters use native functions and quote string literals", () => {
  const sql = browseFilterSql({ name: "items", schema: "main" }, "sqlite", ["name"],
    [{ column: 0, operator: "contains", value: "a'b" }, { column: 0, operator: "notEmpty" }]);
  assert.match(sql, /INSTR\(LOWER\(CAST\("name" AS TEXT\)\), LOWER\('a''b'\)\)/);
  assert.match(sql, /LENGTH\(CAST\("name" AS TEXT\)\) > 0/);
});

test("tabular paging uses every primary key and guards invalid offsets", () => {
  const page = { name: 'transactions', schema: "main", page: 2, pageSize: 500, primaryKeys: ['list"id', "rank"] };
  for (const driver of ["sqlite", "postgres"]) {
    assert.equal(tablePageSql(page, driver), 'SELECT *\nFROM "main"."transactions"\nORDER BY "list""id", "rank"\nLIMIT 501 OFFSET 1000;');
  }
  assert.match(tablePageSql({ ...page, primaryKeys: ['a`b', 'rank'] }, 'mysql'), /ORDER BY `a``b`, `rank`/);
  assert.doesNotMatch(tablePageSql({ ...page, primaryKeys: [] }, 'postgres'), /ORDER BY/);
  assert.throws(() => tablePageSql({ ...page, page: Number.MAX_SAFE_INTEGER }, 'postgres'));
});
