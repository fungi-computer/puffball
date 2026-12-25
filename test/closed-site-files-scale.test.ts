import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { assetBuildMediaType } from "../src/assets.js";
import {
  APP_RELEASE_D1_FRESH_SCHEMA,
  holdTeamFiles,
  removeClosedSiteFiles,
} from "../src/cloudflare.js";
import { sqliteD1 } from "../src/testing.js";

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const maxFiles = 2_000;
const assetPolicy = {
  maxManifestBytes: 8 * 1024 * 1024,
  maxObjectBytes: 16 * 1024 * 1024,
  maxObjects: maxFiles,
  maxTotalBytes: 100 * 1024 * 1024,
};

/** A deleted Site with this many files, in versions of 2,000. */
function deletedSite(
  sqlite: DatabaseSync,
  files: number,
  perVersion = maxFiles,
) {
  sqlite.exec(APP_RELEASE_D1_FRESH_SCHEMA);
  sqlite.exec("INSERT INTO app_release_apps VALUES ('app_site')");
  sqlite.exec(
    "INSERT INTO app_release_team_publishers(app_id,team_id,source_provider,source_repository,source_branch) VALUES ('app_site','team_a','github','repo','main')",
  );
  const release = sqlite.prepare(
    "INSERT INTO app_release_releases VALUES (?,'app_site',?,'digest','source','tree','recipe')",
  );
  const format = sqlite.prepare(
    "INSERT INTO app_release_release_verification_formats VALUES (?,?)",
  );
  const objects = new Map<string, Uint8Array>();
  sqlite.exec("BEGIN");
  for (let version = 0; version < files / perVersion; version += 1) {
    const assets = Array.from({ length: perVersion }, (_, index) => {
      const hash = digest(`${String(version)}-${String(index)}`);
      return {
        path: index === 0 ? "/index.html" : `/file-${String(index)}.css`,
        artifactRef: `artifact:o${"a".repeat(32)}-sha256-${hash}`,
        digest: `sha256:${hash}`,
        version: "one",
        byteLength: 1,
        contentType: index === 0 ? "text/html; charset=utf-8" : "text/css",
      };
    });
    for (const { artifactRef } of assets)
      objects.set(artifactRef, new Uint8Array(1));
    const root = `artifact:${digest(`version-${String(version)}`)}`;
    objects.set(
      root,
      new TextEncoder().encode(
        JSON.stringify({ format: "fungi-assets-v1", base: "/", assets }),
      ),
    );
    release.run(`rel_${String(version)}`, root);
    format.run(`rel_${String(version)}`, assetBuildMediaType);
  }
  sqlite.exec(
    "INSERT INTO app_release_closed_site_files(public_surface_id,app_id,team_id,due_at,state) VALUES ('ps_site','app_site','team_a',0,'waiting')",
  );
  sqlite.exec("COMMIT");
  return objects;
}

it.each([12_000, 30_000])(
  "removes a Site with %i files in a few attempts, each file once",
  async (files) => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      const objects = deletedSite(sqlite, files);
      const total = objects.size;
      expect(total).toBe(files + files / maxFiles);
      const database = sqliteD1(sqlite);
      let clock = 1_000_000;
      let crash = false;
      const removed: string[] = [];
      const bucket = {
        get: (key: string) => {
          const bytes = objects.get(key);
          return Promise.resolve(
            bytes === undefined
              ? null
              : {
                  version: "one",
                  size: bytes.byteLength,
                  arrayBuffer: () => Promise.resolve(bytes.slice().buffer),
                },
          );
        },
        delete: (keys: string[]) => {
          if (crash) return new Promise<never>(() => undefined);
          expect(keys.length).toBeLessThanOrEqual(1_000);
          for (const key of keys) objects.delete(key);
          removed.push(...keys);
          // So slow that one attempt gets through five batches.
          clock += 10_000;
          crash = removed.length === 3_000;
          return Promise.resolve();
        },
      };
      const attempt = () =>
        removeClosedSiteFiles({
          removeRepository: () => Promise.resolve(),
          database,
          bucket,
          assetPolicy,
          now: () => clock,
          limit: 5,
        });

      // The Hub dies between two batches: this attempt never returns.
      void attempt();
      await expect.poll(() => crash).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(removed).toHaveLength(3_000);
      expect(await holdTeamFiles(database, "team_a", clock)).toBe(false);
      expect(await attempt()).toEqual({ sites: 0, files: 0 });
      crash = false;
      clock += 5 * 60_000;

      let attempts = 0;
      let sites = 0;
      while (sites === 0) {
        attempts += 1;
        expect(attempts).toBeLessThan(10);
        const before = removed.length;
        const started = clock;
        ({ sites } = await attempt());
        expect(removed.length).toBeGreaterThan(before);
        // How long this Team can't publish, and that it can right after.
        expect(clock - started).toBeLessThanOrEqual(50_000);
        expect(
          sqlite
            .prepare("SELECT state FROM app_release_closed_site_files")
            .get(),
        ).toEqual({ state: sites === 0 ? "waiting" : "removed" });
      }
      expect(attempts).toBe(Math.ceil((total - 3_000) / 5_000));
      expect(objects.size).toBe(0);
      expect(removed).toHaveLength(total);
      expect(new Set(removed).size).toBe(total);
      expect(await holdTeamFiles(database, "team_a", clock)).toBe(true);
    } finally {
      sqlite.close();
    }
  },
);

// R2 can remove part of a batch and then fail. Without its list, nobody would
// know which files were left.
it("keeps the list of files until every file is gone", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const objects = deletedSite(sqlite, 20, 20);
    let clock = 1_000_000;
    let failing = true;
    const attempt = () =>
      removeClosedSiteFiles({
        removeRepository: () => Promise.resolve(),
        database: sqliteD1(sqlite),
        bucket: {
          get: (key) => {
            const bytes = objects.get(key);
            return Promise.resolve(
              bytes === undefined
                ? null
                : {
                    version: "one",
                    size: bytes.byteLength,
                    arrayBuffer: () => Promise.resolve(bytes.slice().buffer),
                  },
            );
          },
          delete: (keys) => {
            // The first five and the last one go; the rest fail.
            for (const key of failing
              ? [...keys.slice(0, 5), ...keys.slice(-1)]
              : keys)
              objects.delete(key);
            return failing
              ? Promise.reject(new Error("R2 delete removed 6 of 21 keys"))
              : Promise.resolve();
          },
        },
        assetPolicy,
        now: () => clock,
        limit: 5,
      });
    await expect(attempt()).rejects.toThrow("could not be removed");
    failing = false;
    clock += 10 * 60_000;
    expect((await attempt()).sites).toBe(1);
    expect(objects.size).toBe(0);
  } finally {
    sqlite.close();
  }
});
