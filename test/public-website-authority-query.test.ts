import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { createD1AppReleaseStore } from "../src/cloudflare.js";
import { sqliteD1 } from "../src/testing.js";
import { getPromisePublicWebsiteAuthorityReader } from "../src/internal/public-website-authority.js";
import {
  capturePublicRoutePolicy,
  publicRouteKey,
} from "../src/public-route-policy.js";
import { configureD1PublicRoutes } from "../src/public-routes.js";
import {
  emptyAppDeclaration,
  parseAppId,
  parseAppTransitionId,
  parseArtifactRef,
  parseIdempotencyKey,
  parsePublicSurfaceId,
  parseReleaseId,
  parseSha256Digest,
  parseSourceRevision,
  parseStableRoute,
} from "../src/index.js";

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

async function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  databases.push(sqlite);
  sqlite.exec("PRAGMA foreign_keys = ON");
  const migrations = new URL(
    "../../../tooling/deployment/app-release-migrations/",
    import.meta.url,
  );
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql"))
    .sort())
    sqlite.exec(readFileSync(new URL(file, migrations), "utf8"));
  const database = sqliteD1(sqlite);
  const store = createD1AppReleaseStore(database);
  const surfaces = ["orchid", "fern"].map((name) => ({
    appId: parseAppId(`app_${name}`),
    publicSurfaceId: parsePublicSurfaceId(`ps_${name}`),
    stableRoute: parseStableRoute(`/${name}`),
    publisher: {
      kind: "platform" as const,
      teamId: "system-team",
      userId: "operator",
      requestKey: name,
    },
  }));
  await configureD1PublicRoutes(
    database,
    await capturePublicRoutePolicy({
      platformRoutes: surfaces.map(({ appId, stableRoute }) => ({
        appId,
        stableRoute,
      })),
      structuralRoutes: [],
    }),
  );
  const digest = parseSha256Digest(`sha256:${"a".repeat(64)}`);
  for (const surface of surfaces) {
    expect(
      await store.createAppIfAbsent({ appId: surface.appId }),
    ).toMatchObject({ kind: "success" });
    expect(await store.createPublicSurfaceIfAbsent(surface)).toMatchObject({
      kind: "success",
      value: { kind: "created" },
    });
    for (const version of ["a", "b"]) {
      const releaseId = parseReleaseId(
        `rel_${surface.publisher.requestKey}${version}`,
      );
      expect(
        await store.createReleaseIfAbsent({
          appId: surface.appId,
          releaseId,
          artifact: {
            artifactRef: parseArtifactRef(`artifact:${releaseId}`),
            artifactDigest: digest,
            provenance: {
              sourceRevision: parseSourceRevision(`git:${"a".repeat(40)}`),
              sourceTreeDigest: digest,
              buildRecipeDigest: digest,
            },
          },
        }),
      ).toMatchObject({ kind: "success" });
      expect(
        await store.recordReleaseVerification?.({
          releaseId,
          digest,
          mediaType: "application/vnd.fungi.app+json",
          description: {
            format: "fungi-app-v1",
            ui: null,
            backend: null,
            declaration: emptyAppDeclaration,
          },
        }),
      ).toMatchObject({ kind: "success" });
      // Execute the deployed triggers, including the first-promotion route claim.
      sqlite
        .prepare(
          `INSERT INTO app_release_transitions
        (transition_id, operation_kind, idempotency_key, release_id, public_surface_id)
        VALUES (?, 'promotion', ?, ?, ?)`,
        )
        .run(
          parseAppTransitionId(
            `app_transition_${(surface.publisher.requestKey + version).padEnd(21, "x")}`,
          ),
          parseIdempotencyKey(`idem_${releaseId}`),
          releaseId,
          surface.publicSurfaceId,
        );
    }
  }
  const read = getPromisePublicWebsiteAuthorityReader(store);
  if (read === undefined) throw new Error("D1 authority reader is missing");
  return { sqlite, database, read };
}

it("uses surface-indexed transition lookups on the deployed migration chain", async () => {
  const { sqlite, database, read } = await fixture();
  const prepare = vi.spyOn(database, "prepare");
  const stableRoute = parseStableRoute("/orchid");
  expect(await read([{ stableRoute }])).toMatchObject({
    kind: "success",
    value: [{ kind: "selected", releaseId: "rel_orchidb" }],
  });
  const sql = prepare.mock.calls.find(([query]) =>
    query.includes("WITH matching_surfaces"),
  )?.[0];
  if (sql === undefined) throw new Error("Authority query did not execute");
  for (const expectedReleaseId of [null, "rel_orchida"]) {
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(
        publicRouteKey(stableRoute),
        stableRoute,
        expectedReleaseId,
        expectedReleaseId,
      )
      .map((row) => row.detail);
    const transitionPlan = plan.filter((detail) =>
      String(detail).startsWith("SEARCH transition USING INDEX"),
    );
    expect(transitionPlan).toHaveLength(1);
    expect(transitionPlan[0]).toContain(
      "app_release_transitions_selected_surface_idx",
    );
  }
});

it("preserves current, pinned, rollback and revoked authority without changing stored rows", async () => {
  const { sqlite, read } = await fixture();
  const stableRoute = parseStableRoute("/orchid");
  const requests = [
    { stableRoute },
    { stableRoute, expectedReleaseId: parseReleaseId("rel_orchida") },
    { stableRoute, expectedReleaseId: parseReleaseId("rel_ferna") },
    { stableRoute: parseStableRoute("/absent") },
    { stableRoute: parseStableRoute("/fern") },
  ];
  const snapshot = () =>
    sqlite
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name",
      )
      .all()
      .map(({ name }) => ({
        name,
        rows: sqlite
          .prepare(
            `SELECT * FROM "${String(name).replaceAll('"', '""')}" ORDER BY rowid`,
          )
          .all(),
      }));
  const before = snapshot();
  expect(await read(requests)).toMatchObject({
    kind: "success",
    value: [
      {
        kind: "selected",
        releaseId: "rel_orchidb",
        currentReleaseId: "rel_orchidb",
        sequence: 2,
      },
      {
        kind: "selected",
        releaseId: "rel_orchida",
        currentReleaseId: "rel_orchidb",
        sequence: 1,
      },
      { kind: "unselected" },
      { kind: "absent" },
      { kind: "selected", releaseId: "rel_fernb", sequence: 4 },
    ],
  });
  expect(snapshot()).toEqual(before);
  sqlite.exec(`INSERT INTO app_release_transitions (transition_id, operation_kind, idempotency_key, release_id, public_surface_id)
    VALUES ('app_transition_rollbackxxxxxxxxxxxxx', 'rollback', 'idem_rollback', 'rel_orchida', 'ps_orchid');
    INSERT INTO app_release_transitions (transition_id, operation_kind, idempotency_key, release_id, public_surface_id)
    VALUES ('app_transition_revocationxxxxxxxxxxx', 'revocation', 'idem_revocation', 'rel_orchida', NULL);`);
  const afterTransitions = snapshot();
  expect(
    await read([
      { stableRoute },
      { stableRoute, expectedReleaseId: parseReleaseId("rel_orchidb") },
    ]),
  ).toMatchObject({
    kind: "success",
    value: [
      {
        kind: "selected",
        releaseId: "rel_orchida",
        currentReleaseId: "rel_orchida",
        sequence: 5,
        release: { revocation: { kind: "revoked" } },
      },
      {
        kind: "selected",
        releaseId: "rel_orchidb",
        currentReleaseId: "rel_orchida",
        sequence: 2,
        release: { revocation: { kind: "active" } },
      },
    ],
  });
  expect(snapshot()).toEqual(afterTransitions);
});
