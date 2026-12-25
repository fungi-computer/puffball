import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createD1PageTurns } from "../src/internal/page-turns.js";
import { APP_RELEASE_D1_FRESH_SCHEMA } from "../src/cloudflare.js";
import { sqliteD1 } from "../src/testing.js";

const MiB = 1024 * 1024;
let sqlite: DatabaseSync;
beforeEach(() => {
  vi.useFakeTimers();
  sqlite = new DatabaseSync(":memory:");
  sqlite.exec(APP_RELEASE_D1_FRESH_SCHEMA);
});
afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
});

/** Pages that move until they are told to stop, each from an isolate of its own. */
function moving() {
  const running = new Set<string>();
  const finish = new Map<string, () => void>();
  const move = (name: string, size: number) =>
    createD1PageTurns(sqliteD1(sqlite))(size * MiB, async () => {
      running.add(name);
      await new Promise<void>((resolve) => finish.set(name, resolve));
      running.delete(name);
      return name;
    });
  return { move, running, end: (name: string) => finish.get(name)?.() };
}

it("moves at most 200 MiB of large pages at once, in order, and never holds up a small one", async () => {
  const { move, running, end } = moving();
  const first = move("first", 95);
  await vi.advanceTimersByTimeAsync(10);
  const second = move("second", 95);
  await vi.advanceTimersByTimeAsync(10);
  const third = move("third", 95);
  await vi.advanceTimersByTimeAsync(10);
  // It would fit beside the first two, but the third was here earlier.
  const fourth = move("fourth", 6);
  const small = move("small", 4);
  await vi.advanceTimersByTimeAsync(2000);
  expect([...running].sort()).toEqual(["first", "second", "small"]);
  end("second");
  await expect(second).resolves.toBe("second");
  // Far longer than silence would free a place: the first is still at work.
  await vi.advanceTimersByTimeAsync(120_000);
  expect([...running].sort()).toEqual(["first", "fourth", "small", "third"]);
  for (const name of ["first", "third", "fourth", "small"]) end(name);
  await expect(
    Promise.all([first, third, fourth, small]),
  ).resolves.toHaveLength(4);
  expect(
    sqlite.prepare("SELECT count(*) AS n FROM app_release_page_turns").get(),
  ).toEqual({ n: 0 });
});

it("gives up the place of a page that failed", async () => {
  const take = createD1PageTurns(sqliteD1(sqlite));
  await expect(
    take(150 * MiB, () => Promise.reject(new Error("Git is away"))),
  ).rejects.toThrow("Git is away");
  await expect(take(150 * MiB, () => Promise.resolve("next"))).resolves.toBe(
    "next",
  );
});

it("does not wait for a request that was cut off", async () => {
  const { move, running } = moving();
  // Its place stays behind, and nothing says it is still at work.
  sqlite
    .prepare(
      "INSERT INTO app_release_page_turns (turn_id,size,running,seen_at) VALUES ('cut off',?,1,?)",
    )
    .run(150 * MiB, Date.now());
  const next = move("next", 95);
  await vi.advanceTimersByTimeAsync(20_000);
  expect([...running]).toEqual([]);
  await vi.advanceTimersByTimeAsync(11_000);
  expect([...running]).toEqual(["next"]);
  void next;
});

it("never asks the database about a small page", async () => {
  const database = sqliteD1(sqlite);
  const prepare = vi.spyOn(database, "prepare");
  const take = createD1PageTurns(database);
  await expect(take(4 * MiB, () => Promise.resolve("saved"))).resolves.toBe(
    "saved",
  );
  expect(prepare).not.toHaveBeenCalled();
});

it("keeps a page that moved when giving up its place fails", async () => {
  const database = sqliteD1(sqlite);
  const take = createD1PageTurns(database);
  const moved = take(95 * MiB, () => {
    vi.spyOn(database, "prepare").mockImplementation(() => {
      throw new Error("The database is away");
    });
    return Promise.resolve("commit");
  });
  await expect(moved).resolves.toBe("commit");
});

it("lets a page that was silent for a while still have its turn", async () => {
  const { move, running, end } = moving();
  const first = move("first", 150);
  await vi.advanceTimersByTimeAsync(10);
  const slow = move("slow", 95);
  await vi.advanceTimersByTimeAsync(10);
  sqlite
    .prepare("UPDATE app_release_page_turns SET seen_at=? WHERE running=0")
    .run(Date.now() - 60_000);
  const newcomer = move("newcomer", 95);
  await vi.advanceTimersByTimeAsync(10);
  end("first");
  await first;
  await vi.advanceTimersByTimeAsync(6000);
  expect(running.has("slow")).toBe(true);
  end("slow");
  await slow;
  await vi.advanceTimersByTimeAsync(6000);
  end("newcomer");
  await newcomer;
});
