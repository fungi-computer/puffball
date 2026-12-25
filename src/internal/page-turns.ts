import { correlationKey } from "@fungi.computer/cairn";
import type { AppReleaseD1Database } from "../cloudflare.js";
import { reportFailure } from "./failure.js";

const MiB = 1024 * 1024;

/** Must stay word for word what the numbered migration creates. */
export const pageTurnsSchemaSql =
  "CREATE TABLE app_release_page_turns (place INTEGER PRIMARY KEY AUTOINCREMENT, turn_id TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, running INTEGER NOT NULL DEFAULT 0 CHECK (running IN (0,1)), seen_at INTEGER NOT NULL) STRICT;";

/**
 * Bounds how much of large pages moves at the same time. A page over the bound
 * waits, in order; a small one never does. The turns are kept in the database
 * because a host runs this in several isolates that share no memory. A request
 * that was cut off never says it is finished, so silence frees its place.
 */
export function createD1PageTurns(
  database: AppReleaseD1Database,
  {
    limit = 200 * MiB,
    small = 5 * MiB,
    pollMs = 500,
    silentMs = 30_000,
    now = () => Date.now(),
  } = {},
) {
  const run = async (sql: string, ...values: readonly (string | number)[]) => {
    const result = await database
      .prepare(sql)
      .bind(...values)
      .run();
    if (!result.success) throw new Error("Page turns unavailable");
  };
  const mayStart = async (id: string) =>
    (await database
      .prepare(
        `UPDATE app_release_page_turns AS mine SET running=1
       WHERE turn_id=?1 AND NOT EXISTS (
         SELECT 1 FROM app_release_page_turns e
         WHERE e.place<mine.place AND e.seen_at>?2 AND e.running=0
       ) AND (
         NOT EXISTS (SELECT 1 FROM app_release_page_turns e WHERE e.place<mine.place AND e.seen_at>?2)
         OR mine.size+(SELECT sum(e.size) FROM app_release_page_turns e WHERE e.place<mine.place AND e.seen_at>?2)<=?3
       ) RETURNING turn_id`,
      )
      .bind(id, now() - silentMs, limit)
      .first()) !== null;
  return async <A>(size: number, move: () => Promise<A>): Promise<A> => {
    if (size < small) return move();
    const id = correlationKey();
    // A silent page may only be slow and still come back for its place, so its
    // row goes much later than its claim does.
    await run(
      "DELETE FROM app_release_page_turns WHERE seen_at<=?",
      now() - 120 * silentMs,
    );
    await run(
      "INSERT INTO app_release_page_turns (turn_id,size,seen_at) VALUES (?,?,?)",
      id,
      size,
      now(),
    );
    const alive = setInterval(() => {
      // A missed beat is made up by the next one; many missed ones free the place.
      run(
        "UPDATE app_release_page_turns SET seen_at=? WHERE turn_id=?",
        now(),
        id,
      ).catch((cause: unknown) => {
        reportFailure("page.turns", cause);
      });
    }, silentMs / 6);
    try {
      while (!(await mayStart(id)))
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      return await move();
    } finally {
      clearInterval(alive);
      // The page is where it should be either way; silence frees the place.
      await run("DELETE FROM app_release_page_turns WHERE turn_id=?", id).catch(
        (cause: unknown) => {
          reportFailure("page.turns", cause);
        },
      );
    }
  };
}
