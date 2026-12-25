import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { sqliteD1 } from "../src/testing.js";
import {
  APP_RELEASE_D1_FRESH_SCHEMA,
  createD1TeamAppPublisherRegistry,
  createTeamAppReleaseErasure,
} from "../src/cloudflare.js";
import {
  parseAppId,
  parseReleaseId,
  parseSourceRevision,
} from "../src/index.js";

it.each(["fresh", "migrated"] as const)(
  "keeps source sharing publisher-owned and provenance immutable in %s D1",
  async (initialization) => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      if (initialization === "fresh") sqlite.exec(APP_RELEASE_D1_FRESH_SCHEMA);
      else {
        const directory = new URL(
          "../../../tooling/deployment/app-release-migrations/",
          import.meta.url,
        );
        for (const name of readdirSync(directory)
          .filter((name) => name.endsWith(".sql"))
          .sort())
          sqlite.exec(readFileSync(new URL(name, directory), "utf8"));
      }
      const database = sqliteD1(sqlite);
      const registry = createD1TeamAppPublisherRegistry(database);
      const appId = parseAppId(`app_${initialization}`);
      const forkedFrom = {
        appId: parseAppId("app_parent"),
        releaseId: parseReleaseId("rel_parent"),
        license: "MIT",
      };
      const registration = {
        appId,
        teamId: "publisher",
        source: {
          provider: "github" as const,
          repository: "publisher/source",
          branch: "main" as const,
        },
        sourceSharing: { kind: "forkable" as const, license: "MIT" },
        forkedFrom,
      };
      expect(await registry.register(registration)).toMatchObject({
        kind: "created",
      });
      expect(
        await registry.setSourceSharing(appId, "foreign", { kind: "private" }),
      ).toBe("denied");
      expect(await registry.read(appId)).toMatchObject({
        registration: { sourceSharing: { kind: "forkable", license: "MIT" } },
      });
      expect(
        await registry.setSourceSharing(appId, "publisher", {
          kind: "private",
        }),
      ).toBe("updated");
      expect(await registry.register(registration)).toMatchObject({
        kind: "existing",
        registration: { sourceSharing: { kind: "private" }, forkedFrom },
      });
      expect(
        await registry.register({
          ...registration,
          forkedFrom: { ...forkedFrom, releaseId: parseReleaseId("rel_other") },
        }),
      ).toEqual({ kind: "conflict" });
      await expect(
        database
          .prepare(
            "UPDATE app_release_team_publishers SET team_id='foreign' WHERE app_id=?",
          )
          .bind(appId)
          .run(),
      ).rejects.toThrow("write-once");
      await expect(
        database
          .prepare(
            "UPDATE app_release_team_publishers SET fork_metadata=json_set(fork_metadata,'$.forkedFrom.releaseId','rel_other') WHERE app_id=?",
          )
          .bind(appId)
          .run(),
      ).rejects.toThrow("write-once");
    } finally {
      sqlite.close();
    }
  },
);

it("keeps one App per project, in one Team, and erases only the App", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec("PRAGMA foreign_keys=ON");
    sqlite.exec(APP_RELEASE_D1_FRESH_SCHEMA);
    const database = sqliteD1(sqlite);
    const registry = createD1TeamAppPublisherRegistry(database);
    const repository = "appgit_team_a_project";
    sqlite.exec(
      `INSERT INTO publisher_artifacts_repositories VALUES ('${repository}','provider','main','https://artifacts.example.test/project',NULL)`,
    );
    const registration = {
      appId: parseAppId("app_project"),
      teamId: "team_a",
      source: {
        provider: "installation" as const,
        repository,
        branch: "main" as const,
      },
      sourceSharing: { kind: "private" as const },
    };
    expect(await registry.register(registration)).toEqual({
      kind: "created",
      registration,
    });
    expect(await registry.register(registration)).toEqual({
      kind: "existing",
      registration,
    });
    expect(
      await registry.register({ ...registration, teamId: "team_b" }),
    ).toEqual({ kind: "conflict" });
    expect(await registry.authorize(registration.appId, "team_b")).toEqual({
      kind: "denied",
    });
    // A second App for the same project leaves nothing behind.
    await expect(
      registry.register({
        ...registration,
        appId: parseAppId("app_second"),
        teamId: "team_b",
      }),
    ).rejects.toThrow("UNIQUE");
    expect(sqlite.prepare("SELECT app_id FROM app_release_apps").all()).toEqual(
      [{ app_id: "app_project" }],
    );
    // A project carries its own recipe, so a template seed has no meaning.
    await expect(
      registry.register({
        ...registration,
        appId: parseAppId("app_seeded"),
        source: { ...registration.source, repository: "appgit_other" },
        templateSeed: {
          appId: parseAppId("app_template"),
          revision: parseSourceRevision(`git:${"a".repeat(40)}`),
        },
      }),
    ).rejects.toThrow("CHECK");

    const erasure = createTeamAppReleaseErasure(database, {
      head: () => Promise.resolve(null),
      get: () => Promise.resolve(null),
      delete: () => Promise.reject(new Error("No objects may be deleted")),
    });
    // The installation's own erasure deletes its projects, not this one.
    expect(await erasure.preflight("team_a")).toMatchObject({
      apps: [{ appId: "app_project" }],
      repositories: [],
    });
    expect(await erasure.erase("team_a")).toEqual({ apps: 1 });
    expect(await registry.read(registration.appId)).toEqual({ kind: "absent" });
    expect(
      sqlite
        .prepare("SELECT repository_name FROM publisher_artifacts_repositories")
        .all(),
    ).toEqual([{ repository_name: repository }]);
  } finally {
    sqlite.close();
  }
});
