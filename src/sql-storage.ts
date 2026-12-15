import { z } from "zod";

/** Native SQLite interface used for host-owned table inventory and erasure. */
export type OwnedSqlStorage = Readonly<{
  /** Execute eagerly, as native SQLite storage does. */
  exec(
    statement: string,
    ...bindings: (string | number | null)[]
  ): Readonly<{
    /** Materialize the rows returned by this statement. */
    toArray(): readonly unknown[];
  }>;
}>;

const tableRows = z.array(
  z.strictObject({ name: z.string(), drop_statement: z.string() }),
);

function ownedTables(sql: OwnedSqlStorage) {
  // Runtime KV/alarm/quota/replication tables are not product data. Their
  // owning APIs erase those facts and retain the runtime's own bookkeeping.
  // SQLite's %w formatter quotes identifiers; Botanical does not parse or
  // hand-escape SQL identifiers obtained from the native catalog.
  return tableRows.parse(
    sql
      .exec(
        `
    SELECT name, printf('DROP TABLE "%w"', name) AS drop_statement
    FROM sqlite_master WHERE type='table'
    AND name NOT GLOB 'sqlite_*'
    AND name NOT IN ('_cf_KV','_cf_ALARM','_cf_METADATA','_cf_WAKE','_cf_FACETS','_cf_STORAGE_QUOTA','_litestream_seq','_litestream_lock')
    ORDER BY name
  `,
      )
      .toArray(),
  );
}

/** Product tables only, consistently on Workers and celld. */
export function ownedSqlTables(sql: OwnedSqlStorage): readonly string[] {
  return ownedTables(sql).map((row) => row.name);
}

/** Remove product tables while preserving the runtime's own SQL bookkeeping. */
export function dropOwnedSqlTables(sql: OwnedSqlStorage): void {
  for (const row of ownedTables(sql)) sql.exec(row.drop_statement);
}
