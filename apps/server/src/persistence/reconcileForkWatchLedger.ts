import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type MigrationRow = { readonly id: number; readonly name: string };

// Fork-legacy upgrade shim: the fork recorded watch as 69-72 with ThreadMessageSearch at 73;
// merged numbering is ThreadMessageSearch 69 and watch 99-102.
function reconciledForkWatchHistory(
  history: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> {
  const tail = new Map(
    history.flatMap((row) => (row.id >= 69 ? [[row.id, row.name] as const] : [])),
  );
  const forkLegacy =
    tail.size === 5 &&
    tail.get(69) === "WatchScreen" &&
    tail.get(70) === "WatchNotifications" &&
    tail.get(71) === "WatchConnectors" &&
    tail.get(72) === "WatchConnectorVersioning" &&
    tail.get(73) === "ThreadMessageSearch";
  if (!forkLegacy) return history;
  return [...history.filter((row) => row.id < 69), { id: 69, name: "ThreadMessageSearch" }];
}

// Watch migrations are IF NOT EXISTS, so the migrator re-applies them as no-ops at 99-102
// after running the upstream 70-98 the fork never had.
export const reconcileForkWatchLedger = Effect.fn("reconcileForkWatchLedger")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const tables = yield* sql`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
      `;
      if (tables.length === 0) return;
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations
      `;
      const history = rows.map((row) => ({ id: row.migration_id, name: row.name }));
      if (reconciledForkWatchHistory(history) === history) return;
      // Free id 69's primary key before renumbering ThreadMessageSearch onto it.
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id BETWEEN 69 AND 72`;
      yield* sql`UPDATE effect_sql_migrations SET migration_id = 69 WHERE migration_id = 73`;
      yield* Effect.log("Rewrote fork-legacy migration ledger to merged numbering").pipe(
        Effect.annotateLogs({
          threadMessageSearch: "73 -> 69",
          watch: "69-72 re-record at 99-102",
        }),
      );
    }),
  );
});
