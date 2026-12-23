import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { expect, it } from "vitest";
import { sqliteD1 } from "../src/testing.js";
import { z } from "zod";

const sqlValue = z.union([
  z.string(),
  z.number(),
  z.bigint(),
  z.null(),
  z.instanceof(Uint8Array),
]);
import {
  APP_RELEASE_D1_FRESH_SCHEMA,
  createTeamAppReleaseErasure,
  type AppReleaseD1Database,
  type AppReleaseD1PreparedStatement,
  type ErasureBucket,
} from "../src/cloudflare.js";

const bootRows = [
  {
    table: "app_release_boot_results",
    insert:
      "INSERT INTO app_release_boot_results(release_id,check_version,outcome_json,checked_at) VALUES (?,'construction-v1','{}',1)",
  },
  {
    table: "app_release_boot_run_claims",
    insert:
      "INSERT INTO app_release_boot_run_claims(release_id,check_version,claim_id,expires_at) VALUES (?,'construction-v1','claim-one',1000)",
  },
  {
    table: "app_release_boot_capabilities",
    insert:
      "INSERT INTO app_release_boot_capabilities(release_id,token_digest,lease_id,lease_json,expires_at) VALUES (?,lower(hex(randomblob(32))),lower(hex(randomblob(16))),'{}',1000)",
  },
] as const;

it.each([
  ...bootRows.flatMap((row) =>
    [false, true].map((retained) => ({
      ...row,
      retained,
      repositoryFork: "github",
    })),
  ),
  ...["none", "committed", "pending"].map((repositoryFork) => ({
    ...bootRows[0],
    retained: false,
    repositoryFork,
  })),
])(
  "Team App erasure with $table (buyer custody: $retained; repository fork: $repositoryFork)",
  async ({ table, insert, retained, repositoryFork }) => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA foreign_keys=ON");
    sqlite.exec(APP_RELEASE_D1_FRESH_SCHEMA);
    const prepare = (sql: string, values: SQLInputValue[] = []) => ({
      bind: (...next: unknown[]) =>
        prepare(
          sql,
          next.map((value) => sqlValue.parse(value)),
        ),
      first: () => Promise.resolve(sqlite.prepare(sql).get(...values) ?? null),
      all: () =>
        Promise.resolve({
          success: true,
          results: sqlite.prepare(sql).all(...values),
        }),
      run: () => {
        sqlite.prepare(sql).run(...values);
        return Promise.resolve({ success: true, results: [] });
      },
      execute: () => {
        if (/^\s*SELECT\b/u.test(sql))
          return { success: true, results: sqlite.prepare(sql).all(...values) };
        sqlite.prepare(sql).run(...values);
        return { success: true, results: [] };
      },
    });
    const executions = new WeakMap<
      AppReleaseD1PreparedStatement,
      () => ReturnType<ReturnType<typeof prepare>["execute"]>
    >();
    const database: AppReleaseD1Database = {
      prepare: (query) => {
        const statement = prepare(query);
        const register = (
          current: ReturnType<typeof prepare>,
        ): AppReleaseD1PreparedStatement => {
          const bound = {
            ...current,
            bind: (...values: unknown[]) => register(current.bind(...values)),
          };
          executions.set(bound, () => current.execute());
          return bound;
        };
        return register(statement);
      },
      batch: (statements) => {
        sqlite.exec("BEGIN");
        try {
          const results = statements.map((statement) => {
            const execute = executions.get(statement);
            if (!execute) throw new Error("Unknown fixture statement");
            return execute();
          });
          sqlite.exec("COMMIT");
          return Promise.resolve(results);
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      },
    };
    const shared = `artifact:sha256-${"a".repeat(64)}`;
    const exclusive = `artifact:sha256-${"b".repeat(64)}`;
    const objects = new Map([
      [shared, new Uint8Array([1])],
      [exclusive, new Uint8Array([2])],
    ]);
    let interruptR2Once = true;
    const bucket: ErasureBucket = {
      head: (key: string) =>
        Promise.resolve(
          objects.has(key) ? { size: objects.get(key)?.length } : null,
        ),
      get: (key: string) => {
        const bytes = objects.get(key);
        return Promise.resolve(
          bytes
            ? {
                size: bytes.length,
                version: "1",
                arrayBuffer: () =>
                  Promise.resolve(Uint8Array.from(bytes).buffer),
              }
            : null,
        );
      },
      delete: (key: string) => {
        if (key === exclusive && interruptR2Once) {
          interruptR2Once = false;
          throw new Error("R2 interrupted after D1 commit");
        }
        objects.delete(key);
        return Promise.resolve();
      },
    };
    try {
      for (const appId of ["app_one", "app_two"])
        sqlite.prepare("INSERT INTO app_release_apps VALUES (?)").run(appId);
      const publishers: [string, string][] = [
        ["app_one", "team_one"],
        ["app_two", "team_two"],
      ];
      const artifacts = repositoryFork !== "github";
      if (artifacts) {
        const revision = `git:${"a".repeat(40)}`;
        const digest = `sha256:${"a".repeat(64)}`;
        sqlite
          .prepare(
            "INSERT INTO publisher_template_seed_receipts VALUES ('template-repo',?,'app_template',?,?,'{}',?)",
          )
          .run(revision, revision, digest, digest);
        sqlite
          .prepare(
            "INSERT INTO publisher_artifacts_repositories VALUES ('owned-repo','provider-one','main','https://artifacts.example.test/owned',NULL)",
          )
          .run();
        sqlite
          .prepare(
            "INSERT INTO app_release_team_publishers(app_id,team_id,source_provider,source_repository,source_branch,template_app_id,template_seed_revision) VALUES ('app_one','team_one','artifacts','owned-repo','main','app_template',?)",
          )
          .run(revision);
        if (repositoryFork === "committed")
          sqlite
            .prepare(
              "INSERT INTO publisher_artifacts_repositories VALUES ('child-repo','provider-two','main','https://artifacts.example.test/child','owned-repo')",
            )
            .run();
        if (repositoryFork === "pending")
          sqlite
            .prepare(
              "INSERT INTO publisher_artifacts_repositories_pending VALUES ('child-repo','provider-two','main','https://artifacts.example.test/child','owned-repo','fixture-only-token')",
            )
            .run();
      }
      for (const [appId, teamId] of publishers) {
        if (artifacts && appId === "app_one") continue;
        sqlite
          .prepare(
            "INSERT INTO app_release_team_publishers(app_id,team_id,source_provider,source_repository,source_branch) VALUES (?,?,'github',?,'main')",
          )
          .run(appId, teamId, appId);
      }
      const releases: [string, string, string][] = [
        ["rel_one", "app_one", shared],
        ["rel_two", "app_two", shared],
        ["rel_three", "app_one", exclusive],
      ];
      for (const [releaseId, appId, ref] of releases)
        sqlite
          .prepare(
            "INSERT INTO app_release_releases VALUES (?,?,?,'digest','source','tree','recipe')",
          )
          .run(releaseId, appId, ref);
      for (const [releaseId] of releases) sqlite.prepare(insert).run(releaseId);
      if (retained)
        sqlite
          .prepare(
            "INSERT INTO app_release_buyer_references VALUES ('team_two','installation-one','app_one','rel_one','digest','ps_one','/retained',1,'decision-one',1)",
          )
          .run();
      sqlite
        .prepare(
          "INSERT INTO app_release_transitions(transition_id,operation_kind,idempotency_key,release_id) VALUES ('trans_other','revocation','idem_other','rel_two')",
        )
        .run();
      const transition = sqlite
        .prepare(
          "SELECT sequence FROM app_release_transitions WHERE transition_id='trans_other'",
        )
        .get();
      const sequence = Number(transition?.sequence);
      if (!Number.isSafeInteger(sequence) || sequence <= 0)
        throw new Error("Other App transition was not created");
      sqlite
        .prepare(
          "INSERT INTO app_release_transition_obligation_teams(sequence,team_id,state) VALUES (?,'team_one','pending'),(?,'team_two','pending')",
        )
        .run(sequence, sequence);
      sqlite
        .prepare(
          "INSERT INTO app_release_transition_obligation_pages(sequence,cursor_is_initial,cursor_key,complete,team_ids_json) VALUES (?,1,'initial',1,?)",
        )
        .run(sequence, JSON.stringify(["team_one", "team_two"]));
      const eraser = createTeamAppReleaseErasure(database, bucket);
      if (repositoryFork === "pending" || repositoryFork === "committed") {
        const changes = sqlite.prepare("SELECT total_changes() AS count").get();
        await expect(eraser.erase("team_one")).rejects.toThrow(
          "Artifacts repository has descendant forks",
        );
        expect(sqlite.prepare("SELECT total_changes() AS count").get()).toEqual(
          changes,
        );
        expect(
          sqlite
            .prepare(
              "SELECT app_id FROM app_release_team_publishers ORDER BY app_id",
            )
            .all(),
        ).toEqual([{ app_id: "app_one" }, { app_id: "app_two" }]);
        expect(
          sqlite.prepare("SELECT app_id FROM app_release_erasure_jobs").all(),
        ).toEqual([]);
        expect(
          sqlite
            .prepare(
              "SELECT team_ids_json FROM app_release_transition_obligation_pages",
            )
            .get(),
        ).toEqual({ team_ids_json: '["team_one","team_two"]' });
        expect(objects.size).toBe(2);
        expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        return;
      }
      const plan = await eraser.preflight("team_one");
      expect(plan.apps).toEqual([{ appId: "app_one", keys: [exclusive] }]);
      await expect(
        eraser.verifyManifest("team_one", ["app_one", "app_two"], [exclusive]),
      ).rejects.toThrow("unscoped App");
      await expect(
        eraser.verifyManifest("team_one", ["app_one"], [exclusive, shared]),
      ).rejects.toThrow("unscoped R2 object");
      await expect(
        eraser.verifyManifest("team_one", ["app_one"], [exclusive]),
      ).resolves.toMatchObject({ teamId: "team_one" });
      await expect(eraser.erase("team_one")).rejects.toThrow("R2 interrupted");
      const remainingReleases = retained
        ? [{ release_id: "rel_one" }, { release_id: "rel_two" }]
        : [{ release_id: "rel_two" }];
      expect(
        sqlite
          .prepare(`SELECT release_id FROM ${table} ORDER BY release_id`)
          .all(),
      ).toEqual(remainingReleases);
      expect(
        sqlite
          .prepare(
            "SELECT release_id FROM app_release_releases ORDER BY release_id",
          )
          .all(),
      ).toEqual(remainingReleases);
      expect(
        sqlite.prepare("SELECT app_id FROM app_release_erasure_jobs").all(),
      ).toEqual([{ app_id: "app_one" }]);
      expect(objects.has(exclusive)).toBe(true);
      expect(await eraser.erase("team_one")).toEqual({ apps: 1 });
      const readback = await eraser.readback(
        "team_one",
        ["app_one"],
        [exclusive],
      );
      expect(readback.personalClear).toBe(true);
      expect(readback.clear).toBe(!retained);
      expect(readback.retainedArtifacts).toHaveLength(retained ? 1 : 0);
      expect(objects.has(shared)).toBe(true);
      expect(objects.has(exclusive)).toBe(false);
      expect(
        sqlite
          .prepare(
            "SELECT team_id FROM app_release_transition_obligation_teams",
          )
          .all(),
      ).toEqual([{ team_id: "team_two" }]);
      expect(
        sqlite
          .prepare(
            "SELECT team_ids_json FROM app_release_transition_obligation_pages",
          )
          .get(),
      ).toEqual({ team_ids_json: '["team_two"]' });
      expect(await eraser.erase("team_one")).toEqual({ apps: 0 });
      expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(() =>
        sqlite
          .prepare("DELETE FROM app_release_apps WHERE app_id='app_two'")
          .run(),
      ).toThrow("append-only");
    } finally {
      sqlite.close();
    }
  },
);

it.each([
  ...["same-team", "other-team", "unattributed"].flatMap((owner) =>
    ["active", "pending", "activating"].map((state) => ({
      owner,
      state,
      grandchild: "none",
    })),
  ),
  ...["same-team", "other-team"].map((grandchild) => ({
    owner: "same-team",
    state: "active",
    grandchild,
  })),
])(
  "erases only an owned repository fork ($owner, $state, grandchild: $grandchild)",
  async ({ owner, state, grandchild }) => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA foreign_keys=ON");
    sqlite.exec(APP_RELEASE_D1_FRESH_SCHEMA);
    const revision = `git:${"a".repeat(40)}`;
    const digest = `sha256:${"a".repeat(64)}`;
    const bucket: ErasureBucket = {
      head: () => Promise.resolve(null),
      get: () => Promise.resolve(null),
      delete: () =>
        Promise.reject(
          new Error("No Release objects belong to these unpublished forks"),
        ),
    };
    try {
      sqlite
        .prepare(
          "INSERT INTO publisher_template_seed_receipts VALUES ('template-repo',?,'app_template',?,?,'{}',?)",
        )
        .run(revision, revision, digest, digest);
      const appIds = ["app_parent", "app_zfork", "app_other"];
      if (grandchild !== "none") appIds.push("app_zzfork");
      for (const appId of appIds)
        sqlite.prepare("INSERT INTO app_release_apps VALUES (?)").run(appId);
      const registrations: [string, string][] = [
        ["app_parent", "team_one"],
        ["app_other", "team_two"],
      ];
      if (owner !== "unattributed")
        registrations.push([
          "app_zfork",
          owner === "same-team" ? "team_one" : "team_two",
        ]);
      if (grandchild !== "none")
        registrations.push([
          "app_zzfork",
          grandchild === "same-team" ? "team_one" : "team_two",
        ]);
      for (const [appId, teamId] of registrations)
        sqlite
          .prepare(
            "INSERT INTO app_release_team_publishers(app_id,team_id,source_provider,source_repository,source_branch,template_app_id,template_seed_revision) VALUES (?,?,'artifacts',?,'main','app_template',?)",
          )
          .run(appId, teamId, appId, revision);
      for (const repository of ["app_parent", "app_other"])
        sqlite
          .prepare(
            "INSERT INTO publisher_artifacts_repositories VALUES (?,?,'main',?,NULL)",
          )
          .run(
            repository,
            `provider-${repository}`,
            `https://artifacts.example.test/${repository}`,
          );
      if (state !== "pending")
        sqlite
          .prepare(
            "INSERT INTO publisher_artifacts_repositories VALUES ('app_zfork','provider-child','main','https://artifacts.example.test/child','app_parent')",
          )
          .run();
      if (state !== "active")
        sqlite
          .prepare(
            "INSERT INTO publisher_artifacts_repositories_pending VALUES ('app_zfork','provider-child','main','https://artifacts.example.test/child','app_parent','fixture-only-recovery-token')",
          )
          .run();
      if (grandchild !== "none")
        sqlite
          .prepare(
            "INSERT INTO publisher_artifacts_repositories VALUES ('app_zzfork','provider-grandchild','main','https://artifacts.example.test/grandchild','app_zfork')",
          )
          .run();
      const snapshot = () => ({
        apps: sqlite
          .prepare("SELECT app_id FROM app_release_apps ORDER BY app_id")
          .all(),
        publishers: sqlite
          .prepare(
            "SELECT app_id,team_id FROM app_release_team_publishers ORDER BY app_id",
          )
          .all(),
        repositories: sqlite
          .prepare(
            "SELECT repository_name,parent_repository FROM publisher_artifacts_repositories ORDER BY repository_name",
          )
          .all(),
        pending: sqlite
          .prepare(
            "SELECT repository_name,parent_repository FROM publisher_artifacts_repositories_pending ORDER BY repository_name",
          )
          .all(),
      });
      const eraser = createTeamAppReleaseErasure(sqliteD1(sqlite), bucket);
      if (owner !== "same-team" || grandchild === "other-team") {
        const before = snapshot();
        const changes = sqlite.prepare("SELECT total_changes() AS count").get();
        await expect(eraser.erase("team_one")).rejects.toThrow(
          "Artifacts repository has descendant forks",
        );
        expect(snapshot()).toEqual(before);
        expect(sqlite.prepare("SELECT total_changes() AS count").get()).toEqual(
          changes,
        );
      } else {
        await expect(eraser.erase("team_one")).resolves.toEqual({
          apps: grandchild === "same-team" ? 3 : 2,
        });
        expect(snapshot()).toEqual({
          apps: [{ app_id: "app_other" }],
          publishers: [{ app_id: "app_other", team_id: "team_two" }],
          repositories: [
            { repository_name: "app_other", parent_repository: null },
          ],
          pending: [],
        });
        expect(
          (
            await eraser.readback(
              "team_one",
              grandchild === "same-team"
                ? ["app_parent", "app_zfork", "app_zzfork"]
                : ["app_parent", "app_zfork"],
              [],
            )
          ).clear,
        ).toBe(true);
        expect(await eraser.erase("team_one")).toEqual({ apps: 0 });
      }
      expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      sqlite.close();
    }
  },
);

it.each(["team_one", "team_two"])(
  "plans a shared file only when every App using it is erased (%s)",
  async (secondTeam) => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA foreign_keys=ON");
    sqlite.exec(APP_RELEASE_D1_FRESH_SCHEMA);
    const key = "artifact:shared-page";
    let stored = true;
    const bucket: ErasureBucket = {
      head: () => Promise.resolve(stored ? { size: 1 } : null),
      get: () => Promise.resolve(null),
      delete: () => {
        stored = false;
        return Promise.resolve();
      },
    };
    try {
      for (const [appId, teamId] of [
        ["app_one", "team_one"],
        ["app_two", secondTeam],
      ] as const) {
        sqlite.prepare("INSERT INTO app_release_apps VALUES (?)").run(appId);
        sqlite
          .prepare(
            "INSERT INTO app_release_team_publishers(app_id,team_id,source_provider,source_repository,source_branch) VALUES (?,?,'github',?,'main')",
          )
          .run(appId, teamId, appId);
        sqlite
          .prepare(
            "INSERT INTO app_release_releases VALUES (?,?,?,'digest','source','tree','recipe')",
          )
          .run(`rel_${appId}`, appId, key);
      }
      const eraser = createTeamAppReleaseErasure(sqliteD1(sqlite), bucket);
      if (secondTeam === "team_one") {
        const plan = await eraser.verifyManifest(
          "team_one",
          ["app_one", "app_two"],
          [key],
        );
        expect(plan.apps.flatMap((app) => app.keys)).toContain(key);
        await expect(eraser.erase("team_one")).resolves.toEqual({ apps: 2 });
        expect(stored).toBe(false);
        expect(
          (await eraser.readback("team_one", ["app_one", "app_two"], [key]))
            .clear,
        ).toBe(true);
      } else {
        await expect(
          eraser.verifyManifest("team_one", ["app_one"], [key]),
        ).rejects.toThrow("unscoped R2 object");
        expect(
          (await eraser.preflight("team_one")).apps.flatMap((app) => app.keys),
        ).not.toContain(key);
        await expect(eraser.erase("team_one")).resolves.toEqual({ apps: 1 });
        expect(stored).toBe(true);
        expect(
          sqlite.prepare("SELECT app_id FROM app_release_releases").all(),
        ).toEqual([{ app_id: "app_two" }]);
      }
      expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      sqlite.close();
    }
  },
);

it("refuses a repository registered to another Team before any write", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(APP_RELEASE_D1_FRESH_SCHEMA);
  try {
    const revision = `git:${"a".repeat(40)}`;
    const digest = `sha256:${"a".repeat(64)}`;
    sqlite
      .prepare(
        "INSERT INTO publisher_template_seed_receipts VALUES ('template-repo',?,'app_template',?,?,'{}',?)",
      )
      .run(revision, revision, digest, digest);
    sqlite.exec(
      "INSERT INTO publisher_artifacts_repositories VALUES ('shared-repo','provider','main','https://artifacts.example.test/shared',NULL)",
    );
    for (const [appId, teamId] of [
      ["app_one", "team_one"],
      ["app_two", "team_two"],
    ] as const) {
      sqlite.prepare("INSERT INTO app_release_apps VALUES (?)").run(appId);
      sqlite
        .prepare(
          "INSERT INTO app_release_team_publishers(app_id,team_id,source_provider,source_repository,source_branch,template_app_id,template_seed_revision) VALUES (?,?,'artifacts','shared-repo','main','app_template',?)",
        )
        .run(appId, teamId, revision);
    }
    const bucket: ErasureBucket = {
      head: () => Promise.resolve(null),
      get: () => Promise.resolve(null),
      delete: () => Promise.reject(new Error("No objects may be deleted")),
    };
    const before = sqlite.prepare("SELECT total_changes() AS count").get();
    await expect(
      createTeamAppReleaseErasure(sqliteD1(sqlite), bucket).erase("team_one"),
    ).rejects.toThrow("shared with another Team");
    expect(sqlite.prepare("SELECT total_changes() AS count").get()).toEqual(
      before,
    );
  } finally {
    sqlite.close();
  }
});

it.each(["pending", "activated", "foreign"])(
  "inventories an unfinished fork of a retained platform App (%s)",
  async (state) => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA foreign_keys=ON");
    sqlite.exec(APP_RELEASE_D1_FRESH_SCHEMA);
    try {
      sqlite.exec(
        "INSERT INTO publisher_artifacts_repositories VALUES ('platform-repo','platform','main','https://artifacts.example.test/platform',NULL)",
      );
      if (state !== "activated")
        sqlite.exec(
          "INSERT INTO publisher_artifacts_repositories_pending VALUES ('app_pending','child','main','https://artifacts.example.test/child','platform-repo','fixture-only-recovery-token')",
        );
      else
        sqlite.exec(
          "INSERT INTO publisher_artifacts_repositories VALUES ('app_pending','child','main','https://artifacts.example.test/child','platform-repo')",
        );
      if (state === "foreign") {
        const revision = `git:${"a".repeat(40)}`;
        sqlite
          .prepare(
            "INSERT INTO publisher_template_seed_receipts VALUES ('template-repo',?,'app_template',?,?,'{}',?)",
          )
          .run(
            revision,
            revision,
            `sha256:${"a".repeat(64)}`,
            `sha256:${"a".repeat(64)}`,
          );
        sqlite.exec("INSERT INTO app_release_apps VALUES ('app_pending')");
        sqlite
          .prepare(
            "INSERT INTO app_release_team_publishers(app_id,team_id,source_provider,source_repository,source_branch,template_app_id,template_seed_revision) VALUES ('app_pending','team_other','artifacts','app_pending','main','app_template',?)",
          )
          .run(revision);
      }
      const bucket: ErasureBucket = {
        head: () => Promise.resolve(null),
        get: () => Promise.resolve(null),
        delete: () =>
          Promise.reject(new Error("No source objects are in this bucket")),
      };
      const requests = (teamId: string) => {
        expect(teamId).toBe("team_one");
        return Promise.resolve([
          { appId: "app_pending", repository: "app_pending" },
        ]);
      };
      const eraser = createTeamAppReleaseErasure(
        sqliteD1(sqlite),
        bucket,
        undefined,
        Date.now,
        requests,
      );
      const before = sqlite.prepare("SELECT total_changes() AS count").get();
      if (state !== "pending") {
        await expect(eraser.erase("team_one")).rejects.toThrow("operator");
        expect(sqlite.prepare("SELECT total_changes() AS count").get()).toEqual(
          before,
        );
      } else {
        expect((await eraser.preflight("team_one")).repositories).toContain(
          "app_pending",
        );
        expect((await eraser.readback("team_one", [], [])).clear).toBe(false);
        await expect(eraser.erase("team_one")).resolves.toEqual({ apps: 0 });
        expect(
          sqlite
            .prepare(
              "SELECT repository_name FROM publisher_artifacts_repositories_pending",
            )
            .all(),
        ).toEqual([]);
        expect((await eraser.readback("team_one", [], [])).clear).toBe(true);
        expect(await eraser.erase("team_one")).toEqual({ apps: 0 });
      }
      expect(
        sqlite
          .prepare(
            "SELECT repository_name FROM publisher_artifacts_repositories WHERE repository_name='platform-repo'",
          )
          .get(),
      ).toEqual({ repository_name: "platform-repo" });
      expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      sqlite.close();
    }
  },
);

it.each([
  "app-identity",
  "team-identity",
  "repository-identity",
  "race-app",
  "race-repository",
  "race-active",
])("protects fork metadata at both checks (%s)", async (scenario) => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON");
  sqlite.exec(APP_RELEASE_D1_FRESH_SCHEMA);
  try {
    const revision = `git:${"a".repeat(40)}`;
    sqlite
      .prepare(
        "INSERT INTO publisher_template_seed_receipts VALUES ('template-repo',?,'app_template',?,?,'{}',?)",
      )
      .run(
        revision,
        revision,
        `sha256:${"a".repeat(64)}`,
        `sha256:${"a".repeat(64)}`,
      );
    sqlite.exec(
      "INSERT INTO publisher_artifacts_repositories VALUES ('app_parent','parent','main','https://artifacts.example.test/parent',NULL); INSERT INTO publisher_artifacts_repositories_pending VALUES ('app_pending','child','main','https://artifacts.example.test/child','app_parent','fixture-only-recovery-token')",
    );
    const register = (appId: string, teamId: string, repository: string) => {
      sqlite.prepare("INSERT INTO app_release_apps VALUES (?)").run(appId);
      sqlite
        .prepare(
          "INSERT INTO app_release_team_publishers(app_id,team_id,source_provider,source_repository,source_branch,template_app_id,template_seed_revision) VALUES (?,?,'artifacts',?,'main','app_template',?)",
        )
        .run(appId, teamId, repository, revision);
    };
    if (scenario === "app-identity")
      register("app_other", "team_one", "app_pending");
    if (scenario === "team-identity")
      register("app_pending", "team_other", "app_pending");
    if (scenario === "repository-identity")
      register("app_pending", "team_one", "other-repo");
    const native = sqliteD1(sqlite);
    let raced = false;
    const database: AppReleaseD1Database = {
      ...native,
      prepare: (sql) => {
        const statement = native.prepare(sql);
        if (
          !sql.startsWith(
            "DELETE FROM publisher_artifacts_repositories_pending WHERE repository_name=?",
          )
        )
          return statement;
        return {
          ...statement,
          bind: (...values) => {
            const bound = statement.bind(...values);
            return {
              ...bound,
              run: () => {
                if (!raced) {
                  raced = true;
                  if (scenario === "race-app")
                    register("app_pending", "team_other", "other-repo");
                  if (scenario === "race-repository")
                    register("app_other", "team_other", "app_pending");
                  if (scenario === "race-active")
                    sqlite.exec(
                      "INSERT INTO publisher_artifacts_repositories VALUES ('app_pending','child','main','https://artifacts.example.test/child','app_parent')",
                    );
                }
                return bound.run();
              },
            };
          },
        };
      },
    };
    const eraser = createTeamAppReleaseErasure(
      database,
      {
        head: () => Promise.resolve(null),
        get: () => Promise.resolve(null),
        delete: () =>
          Promise.reject(new Error("No files may be deleted by fork cleanup")),
      },
      undefined,
      Date.now,
      () =>
        Promise.resolve([{ appId: "app_pending", repository: "app_pending" }]),
    );
    if (scenario.endsWith("identity"))
      await expect(eraser.preflightForks("team_one")).rejects.toMatchObject({
        reason: "repository_shared",
      });
    else
      await expect(eraser.eraseForks("team_one")).rejects.toMatchObject({
        reason: "unfinished_fork",
      });
    // Checking only the refusal misses a deleted pending row: the later
    // readback can refuse too. The stored recovery token must remain intact.
    expect(
      sqlite
        .prepare(
          "SELECT count(*) AS n FROM publisher_artifacts_repositories_pending WHERE repository_name='app_pending' AND initial_token='fixture-only-recovery-token'",
        )
        .get(),
    ).toEqual({ n: 1 });
    expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    sqlite.close();
  }
});
