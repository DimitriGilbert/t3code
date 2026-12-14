import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type MigrationRow = { readonly id: number; readonly name: string };
type MigrationManifest = ReadonlyArray<readonly [id: number, name: string]>;

const WATCH_MIGRATION_NAMES = new Set([
  "WatchScreen",
  "WatchNotifications",
  "WatchConnectors",
  "WatchConnectorVersioning",
]);

// Fork upgrade shim: the fork numbers its watch migrations directly above upstream's last, so
// every upstream merge that adds migrations moves them. Ledgers recorded watch at 69-72 (legacy,
// with ThreadMessageSearch at 73), 99-102, 111-114, 119-123, 134-137 and 136-139, ids upstream's
// migrations now hold. Merged numbering is ThreadMessageSearch 69, upstream 99-144, watch 145-148.
const isForkLegacyWatchHistory = (history: ReadonlyArray<MigrationRow>): boolean => {
  const tail = new Map(
    history.flatMap((row) => (row.id >= 69 ? [[row.id, row.name] as const] : [])),
  );
  return (
    tail.size === 5 &&
    tail.get(69) === "WatchScreen" &&
    tail.get(70) === "WatchNotifications" &&
    tail.get(71) === "WatchConnectors" &&
    tail.get(72) === "WatchConnectorVersioning" &&
    tail.get(73) === "ThreadMessageSearch"
  );
};

// A watch row is stale when this build's manifest puts another name at its id. The position alone
// cannot tell: one new upstream migration moves watch on by a single id, onto ids its old rows
// hold. The legacy numbering is left alone, because only a whole legacy ledger can be renumbered.
const staleWatchIds = (history: ReadonlyArray<MigrationRow>, manifest: MigrationManifest) => {
  const names = new Map(manifest);
  return history.flatMap((row) =>
    row.id > 73 && WATCH_MIGRATION_NAMES.has(row.name) && names.get(row.id) !== row.name
      ? [row.id]
      : [],
  );
};

/** The history as startup's fork-watch reconciliation leaves it. */
export function reconciledForkWatchHistory(
  history: ReadonlyArray<MigrationRow>,
  manifest: MigrationManifest,
): ReadonlyArray<MigrationRow> {
  if (isForkLegacyWatchHistory(history)) {
    return [...history.filter((row) => row.id < 69), { id: 69, name: "ThreadMessageSearch" }];
  }
  const stale = new Set(staleWatchIds(history, manifest));
  return stale.size === 0 ? history : history.filter((row) => !stale.has(row.id));
}

// Watch migrations are IF NOT EXISTS, so the migrator re-applies them as no-ops at 145-148
// after running the upstream migrations that hold their old ids. The stale check runs before the
// transaction: checkMigrations rejects a stale fork ledger, so this must run first, and a no-op
// startup must still take no write lock.
export const reconcileForkWatchLedger = Effect.fn("reconcileForkWatchLedger")(function* (
  manifest: MigrationManifest,
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations
  `;
  const history = rows.map((row) => ({ id: row.migration_id, name: row.name }));
  if (isForkLegacyWatchHistory(history)) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        // Free id 69's primary key before renumbering ThreadMessageSearch onto it.
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id BETWEEN 69 AND 72`;
        yield* sql`UPDATE effect_sql_migrations SET migration_id = 69 WHERE migration_id = 73`;
      }),
    );
    yield* Effect.log("Rewrote fork-legacy migration ledger to merged numbering").pipe(
      Effect.annotateLogs({ threadMessageSearch: "73 -> 69", watch: "re-records at 145-148" }),
    );
    return;
  }
  const stale = staleWatchIds(history, manifest);
  if (stale.length === 0) return;
  yield* sql.withTransaction(
    sql`DELETE FROM effect_sql_migrations WHERE migration_id IN ${sql.in(stale)}`,
  );
  yield* Effect.log("Rewrote fork migration ledger to merged numbering").pipe(
    Effect.annotateLogs({ watch: `${stale.join(", ")} re-record at 145-148` }),
  );
});
