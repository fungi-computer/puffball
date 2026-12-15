import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { dropOwnedSqlTables, ownedSqlTables } from "../src/sql-storage.js";

it("keeps runtime metadata and uses SQLite's own identifier quoting for product erasure", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(
      'CREATE TABLE _cf_KV (value TEXT); CREATE TABLE _cf_STORAGE_QUOTA (value INTEGER); CREATE TABLE _litestream_seq (value INTEGER); CREATE TABLE media_voices (value TEXT); CREATE TABLE "a""b" (value TEXT); CREATE TABLE sqliteCustomerData(value TEXT)',
    );
    const sql = {
      exec: (statement: string, ...bindings: (string | number | null)[]) => {
        const prepared = database.prepare(statement);
        const rows =
          prepared.columns().length > 0
            ? prepared.all(...bindings)
            : (prepared.run(...bindings), []);
        return { toArray: () => rows };
      },
    };
    expect(ownedSqlTables(sql)).toEqual([
      'a"b',
      "media_voices",
      "sqliteCustomerData",
    ]);
    dropOwnedSqlTables(sql);
    expect(ownedSqlTables(sql)).toEqual([]);
    expect(
      database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
        )
        .all()
        .map((row) => row.name),
    ).toEqual(["_cf_KV", "_cf_STORAGE_QUOTA", "_litestream_seq"]);
  } finally {
    database.close();
  }
});
