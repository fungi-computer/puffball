import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { sqliteD1 } from "../src/testing.js";
import {
  APP_RELEASE_D1_FRESH_SCHEMA,
  createD1TeamAppPublisherRegistry,
} from "../src/cloudflare.js";
import { parseAppId, parseReleaseId } from "../src/index.js";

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
