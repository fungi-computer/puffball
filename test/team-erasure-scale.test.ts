import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import {
  APP_RELEASE_D1_FRESH_SCHEMA,
  createTeamAppReleaseErasure,
} from "../src/cloudflare.js";
import { sqliteD1 } from "../src/testing.js";

// Every Team's versions share one catalog. How many there are together must not
// decide whether one Team can be erased.
it("erases a Team while the catalog holds more than 10,000 versions", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(APP_RELEASE_D1_FRESH_SCHEMA);
    const release = sqlite.prepare(
      "INSERT INTO app_release_releases VALUES (?,?,?,'digest','source','tree','recipe')",
    );
    for (const team of ["one", "two"]) {
      sqlite
        .prepare("INSERT INTO app_release_apps VALUES (?)")
        .run(`app_${team}`);
      sqlite
        .prepare(
          "INSERT INTO app_release_team_publishers(app_id,team_id,source_provider,source_repository,source_branch) VALUES (?,?,'github',?,'main')",
        )
        .run(`app_${team}`, `team_${team}`, `repo_${team}`);
    }
    release.run("rel_one", "app_one", "artifact:one");
    sqlite.exec("BEGIN");
    for (let index = 0; index < 10_001; index += 1)
      release.run(`rel_two_${String(index)}`, "app_two", "artifact:two");
    sqlite.exec("COMMIT");
    const objects = new Set(["artifact:one", "artifact:two"]);
    const eraser = createTeamAppReleaseErasure(sqliteD1(sqlite), {
      head: (key) => Promise.resolve(objects.has(key) ? {} : null),
      get: () => Promise.resolve(null),
      delete: (key) => {
        objects.delete(key);
        return Promise.resolve();
      },
    });
    await expect(eraser.erase("team_one")).resolves.toEqual({ apps: 1 });
    expect([...objects]).toEqual(["artifact:two"]);
  } finally {
    sqlite.close();
  }
});
