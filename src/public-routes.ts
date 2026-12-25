import * as Schema from "effect/Schema";
import {
  appIdSchema,
  publicSurfaceIdSchema,
  releaseIdSchema,
  stableRouteSchema,
} from "./internal/app-release-schema.js";
import type { AppReleaseD1Database } from "./cloudflare.js";
import {
  capturePublicRoutePolicy,
  publicRouteKey,
  publicRoutePolicy,
} from "./public-route-policy.js";

export type CapturedPublicRoutePolicy = Awaited<
  ReturnType<typeof capturePublicRoutePolicy>
>;
const policyRowSchema = Schema.Struct({
  version: Schema.Number,
  digest: Schema.String,
});

/** Fail closed until the operator has installed this exact deployment policy. */
export async function publicRoutePolicyReady(
  database: AppReleaseD1Database,
  policy: CapturedPublicRoutePolicy,
): Promise<boolean> {
  const row = await database
    .prepare(
      "SELECT version,digest FROM app_release_route_policy WHERE singleton=1",
    )
    .first();
  if (row === null) return false;
  const found = Schema.decodeUnknownSync(policyRowSchema)(row);
  return found.version === policy.version && found.digest === policy.digest;
}

/** Operator composition only; values come from its captured deployment, not a request. */
export async function configureD1PublicRoutes(
  database: AppReleaseD1Database,
  policy: CapturedPublicRoutePolicy,
): Promise<void> {
  if (await publicRoutePolicyReady(database, policy)) return;
  const exact = new Map<string, string>();
  for (const word of [
    ...publicRoutePolicy.reservedWords,
    ...policy.configuration.structuralRoutes,
  ])
    exact.set(publicRouteKey(word), word);
  const statements = [
    database.prepare("DELETE FROM app_release_reserved_route_keys"),
    database.prepare("DELETE FROM app_release_route_brand_exceptions"),
    database.prepare("DELETE FROM app_release_platform_routes"),
    ...[...exact].map(([key, word]) =>
      database
        .prepare(
          "INSERT INTO app_release_reserved_route_keys(word,route_key,match_kind) VALUES (?,?,'exact')",
        )
        .bind(word, key),
    ),
    ...publicRoutePolicy.brandPrefixes.map((word) =>
      database
        .prepare(
          "INSERT INTO app_release_reserved_route_keys(word,route_key,match_kind) VALUES (?,?,'prefix')",
        )
        .bind(word, publicRouteKey(word)),
    ),
    ...publicRoutePolicy.brandWordExceptions.map((word) =>
      database
        .prepare(
          "INSERT INTO app_release_route_brand_exceptions(word,route_key) VALUES (?,?)",
        )
        .bind(word, publicRouteKey(word)),
    ),
    ...policy.configuration.platformRoutes.map(({ appId, stableRoute }) =>
      database
        .prepare(
          "INSERT INTO app_release_platform_routes(stable_route,route_key,app_id) VALUES (?,?,?)",
        )
        .bind(stableRoute, publicRouteKey(stableRoute), appId),
    ),
    database
      .prepare(
        `INSERT INTO app_release_route_policy
      (singleton,version,digest,config_json,max_team_routes,max_unused_surfaces_per_app)
      VALUES (1,?,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET
      version=excluded.version,digest=excluded.digest,config_json=excluded.config_json,
      max_team_routes=excluded.max_team_routes,max_unused_surfaces_per_app=excluded.max_unused_surfaces_per_app`,
      )
      .bind(
        policy.version,
        policy.digest,
        policy.json,
        // Credit is a Team's limit, never a number of addresses.
        Number.MAX_SAFE_INTEGER,
        publicRoutePolicy.maxUnusedSurfacesPerApp,
      ),
  ];
  const result = await database.batch(statements);
  if (result.length !== statements.length || result.some((row) => !row.success))
    throw new Error("Public route policy projection unavailable");
}

/** Whether a Surface has its address already; promoting it takes no new one. */
export async function holdsPublicAddress(
  database: AppReleaseD1Database,
  publicSurfaceId: string,
): Promise<boolean> {
  const row = await database
    .prepare(
      "SELECT 1 FROM app_release_route_claims WHERE public_surface_id=? AND state='held'",
    )
    .bind(publicSurfaceId)
    .first();
  return row !== null;
}

/** Why the catalog refused a customer's address; asked only after it did. */
export type PublicRouteRefusal = "reserved" | "taken";
const routeRefusalSchema = Schema.Struct({
  reserved: Schema.Literals([0, 1]),
  taken: Schema.Literals([0, 1]),
});

/**
 * The insertion decides; this only finds words for its refusal. A held, blocked
 * or look-alike address reads as taken: whose it is or was stays private.
 */
export async function readD1PublicRouteRefusal(
  database: AppReleaseD1Database,
  input: Readonly<{ teamId: string; stableRoute: string }>,
): Promise<PublicRouteRefusal | undefined> {
  const key = publicRouteKey(input.stableRoute);
  const row = await database
    .prepare(
      `WITH wanted(route_key,team_id) AS (VALUES (?,?))
    SELECT
      (EXISTS (SELECT 1 FROM app_release_platform_routes p WHERE p.route_key=w.route_key)
        OR EXISTS (SELECT 1 FROM app_release_reserved_route_keys k
          WHERE (k.match_kind='exact' AND k.route_key=w.route_key)
             OR (k.match_kind='prefix' AND substr(w.route_key,1,length(k.route_key))=k.route_key
                 AND NOT EXISTS (SELECT 1 FROM app_release_route_brand_exceptions x WHERE x.route_key=w.route_key)))) AS reserved,
      (EXISTS (SELECT 1 FROM app_release_route_claims c WHERE c.route_key=w.route_key)
        OR EXISTS (SELECT 1 FROM app_release_route_holds h WHERE h.route_key=w.route_key AND h.until_s>unixepoch())
        OR EXISTS (SELECT 1 FROM app_release_team_route_blocks b WHERE b.team_id=w.team_id AND b.route_key=w.route_key)) AS taken
    FROM wanted w`,
    )
    .bind(key, input.teamId)
    .first();
  const found = Schema.decodeUnknownSync(routeRefusalSchema)(row);
  if (found.reserved === 1) return "reserved";
  return found.taken === 1 ? "taken" : undefined;
}

const heldClaimSchema = Schema.Struct({
  app_id: Schema.String,
  public_surface_id: Schema.String,
  team_id: Schema.String,
  user_id: Schema.String,
  stable_route: Schema.String,
});

const sellerRouteJoins = `FROM app_release_route_claims c
    JOIN app_release_public_surfaces s ON s.public_surface_id=c.public_surface_id
    JOIN app_release_team_publishers p ON p.app_id=s.app_id AND p.team_id=c.team_id`;
const teamAppRouteCustody = `c.state='held' AND s.authority_kind='customer'
      AND s.site_name IS NULL
      AND NOT EXISTS (SELECT 1 FROM app_release_surface_retirements r WHERE r.public_surface_id=c.public_surface_id)
      AND NOT EXISTS (SELECT 1 FROM app_release_team_route_blocks b WHERE b.team_id=c.team_id AND b.route_key=c.route_key)` as const;
const currentlyOffline =
  "app_release_offline_surfaces o WHERE o.public_surface_id=c.public_surface_id AND o.reopened_at IS NULL" as const;
/**
 * What a Team may list: an App at an address people can open, made from a fork
 * or from one of its own projects. A Site or another host's repository is not.
 */
const sellerRouteCustody = `${teamAppRouteCustody}
      AND NOT EXISTS (SELECT 1 FROM ${currentlyOffline})
      AND (p.source_provider='installation'
        OR (p.source_provider='artifacts' AND p.source_repository=p.app_id
          AND p.template_app_id IS NOT NULL AND p.template_app_id<>p.app_id
          AND p.template_seed_revision IS NOT NULL))` as const;

/** Live seller custody; a buyer entitlement or a historical Surface is never ownership. */
export async function ownsD1PublicRoute(
  database: AppReleaseD1Database,
  input: {
    readonly teamId: string;
    readonly appId: string;
    readonly stableRoute: string;
  },
): Promise<boolean> {
  const row = await database
    .prepare(
      `SELECT s.app_id,c.public_surface_id,c.team_id,c.user_id,c.stable_route
    ${sellerRouteJoins}
    WHERE c.route_key=? AND c.stable_route=? AND c.team_id=? AND s.app_id=?
      AND ${sellerRouteCustody}`,
    )
    .bind(
      publicRouteKey(input.stableRoute),
      input.stableRoute,
      input.teamId,
      input.appId,
    )
    .first();
  if (row === null) return false;
  Schema.decodeUnknownSync(heldClaimSchema)(row);
  return true;
}

const ownedPublicRouteSchema = Schema.Struct({
  appId: appIdSchema,
  publicSurfaceId: publicSurfaceIdSchema,
  stableRoute: stableRouteSchema,
  releaseId: releaseIdSchema,
});
export type OwnedPublicRoute = Schema.Schema.Type<
  typeof ownedPublicRouteSchema
>;

const teamAppRouteSchema = Schema.Struct({
  ...ownedPublicRouteSchema.fields,
  /** The closure to name when the address is opened again; null while it is online. */
  offline: Schema.NullOr(Schema.String),
});
export type TeamAppRoute = Schema.Schema.Type<typeof teamAppRouteSchema>;

/** Every public address of this Team's Apps, forks and projects alike. Sites have their own list. */
export async function listD1TeamAppRoutes(
  database: AppReleaseD1Database,
  teamId: string,
): Promise<readonly TeamAppRoute[]> {
  return Schema.decodeUnknownSync(Schema.Array(teamAppRouteSchema))(
    await listHeldRoutes(database, teamId, teamAppRouteCustody),
  );
}

/** The addresses this Team may sell from, with their current promotion or rollback. */
export async function listD1OwnedPublicRoutes(
  database: AppReleaseD1Database,
  teamId: string,
): Promise<readonly OwnedPublicRoute[]> {
  return Schema.decodeUnknownSync(Schema.Array(ownedPublicRouteSchema))(
    await listHeldRoutes(database, teamId, sellerRouteCustody),
  );
}

async function listHeldRoutes(
  database: AppReleaseD1Database,
  teamId: string,
  custody: typeof sellerRouteCustody | typeof teamAppRouteCustody,
) {
  const { results } = await database
    .prepare(
      `SELECT s.app_id AS appId,c.public_surface_id AS publicSurfaceId,
      c.stable_route AS stableRoute,t.release_id AS releaseId,
      (SELECT o.operation_id FROM ${currentlyOffline}) AS offline
    ${sellerRouteJoins}
    JOIN app_release_transitions t ON t.public_surface_id=c.public_surface_id
    WHERE c.team_id=? AND ${custody}
      AND t.operation_kind IN ('promotion','rollback')
      AND t.sequence=(SELECT MAX(latest.sequence) FROM app_release_transitions latest
        WHERE latest.public_surface_id=c.public_surface_id AND latest.operation_kind IN ('promotion','rollback'))
    ORDER BY s.app_id,c.public_surface_id`,
    )
    .bind(teamId)
    .all();
  return results;
}

/** Which of a Team's App addresses to close, by the page's row or by what is gone. */
export type OfflineRouteTarget =
  | Readonly<{ kind: "surface"; publicSurfaceId: string }>
  | Readonly<{ kind: "app"; appId: string }>
  | Readonly<{ kind: "project"; repository: string }>;

export type OfflineRouteRequest = Readonly<{
  teamId: string;
  target: OfflineRouteTarget;
  operationId: string;
  actorId: string;
  cause: "owner" | "uninstalled" | "project-deleted";
}>;

function offlineSubject(target: OfflineRouteTarget) {
  switch (target.kind) {
    case "surface":
      return { sql: "s.public_surface_id=?", value: target.publicSurfaceId };
    case "app":
      return { sql: "s.app_id=?", value: target.appId };
    case "project":
      return {
        sql: "p.source_provider='installation' AND p.source_repository=?",
        value: target.repository,
      };
  }
}

/**
 * Close a Team's App addresses. Each keeps its claim. A new operation replaces
 * the closure that is there, so nobody who saw only that one can end it.
 * Repeating an operation changes nothing, also after its address was opened
 * again. Answers whether the Team has any address the target names.
 */
export async function takeD1AppRoutesOffline(
  database: AppReleaseD1Database,
  input: OfflineRouteRequest,
): Promise<boolean> {
  const { sql, value } = offlineSubject(input.target);
  const held = `${sellerRouteJoins}
    WHERE c.team_id=? AND ${sql} AND ${teamAppRouteCustody}`;
  await database.batch([
    database
      .prepare(
        `UPDATE app_release_offline_surfaces SET reopened_at=unixepoch()
        WHERE reopened_at IS NULL
          AND public_surface_id IN (SELECT c.public_surface_id ${held})
          AND NOT EXISTS (SELECT 1 FROM app_release_offline_surfaces known
            WHERE known.public_surface_id=app_release_offline_surfaces.public_surface_id
              AND known.operation_id=?)`,
      )
      .bind(input.teamId, value, input.operationId),
    database
      .prepare(
        `INSERT INTO app_release_offline_surfaces(public_surface_id,operation_id,cause,actor_id,closed_at)
        SELECT c.public_surface_id,?,?,?,unixepoch() ${held}
        ON CONFLICT DO NOTHING`,
      )
      .bind(input.operationId, input.cause, input.actorId, input.teamId, value),
  ]);
  const owned = await database
    .prepare(`SELECT c.public_surface_id ${held} LIMIT 1`)
    .bind(input.teamId, value)
    .first();
  return owned !== null;
}

/** Which of these Apps lost the project they were made from. That is final. */
export async function deletedD1ProjectApps(
  database: AppReleaseD1Database,
  appIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const { results } = await database
    .prepare(
      `SELECT DISTINCT s.app_id FROM app_release_public_surfaces s
      JOIN app_release_offline_surfaces o ON o.public_surface_id=s.public_surface_id
      WHERE o.cause='project-deleted' AND s.app_id IN (SELECT value FROM json_each(?))`,
    )
    .bind(JSON.stringify(appIds))
    .all();
  return new Set(
    Schema.decodeUnknownSync(
      Schema.Array(Schema.Struct({ app_id: Schema.String })),
    )(results).map(({ app_id }) => app_id),
  );
}

/** The current closure of one address, or null while it is online. */
export async function readD1OfflineRoute(
  database: AppReleaseD1Database,
  publicSurfaceId: string,
): Promise<string | null> {
  const row = await database
    .prepare(
      "SELECT operation_id FROM app_release_offline_surfaces WHERE public_surface_id=? AND reopened_at IS NULL",
    )
    .bind(publicSurfaceId)
    .first();
  return row === null
    ? null
    : Schema.decodeUnknownSync(Schema.Struct({ operation_id: Schema.String }))(
        row,
      ).operation_id;
}

/** End exactly the closure that was seen, never one made later. */
export async function reopenD1AppRoute(
  database: AppReleaseD1Database,
  input: Readonly<{ publicSurfaceId: string; operationId: string }>,
): Promise<void> {
  await database
    .prepare(
      "UPDATE app_release_offline_surfaces SET reopened_at=unixepoch() WHERE public_surface_id=? AND operation_id=? AND reopened_at IS NULL",
    )
    .bind(input.publicSurfaceId, input.operationId)
    .run();
}

/**
 * Why visitors may not open this address now. `seller` is a closed Team and
 * final; `offline` is the Team's own choice. Installed Apps never ask this, and
 * the answer never depends on Global availability.
 */
export async function closedD1PublicRoute(input: {
  catalog: AppReleaseD1Database;
  route: string;
}): Promise<"seller" | "offline" | null> {
  const row = await input.catalog
    .prepare(
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM app_release_closed_sellers closed WHERE closed.team_id=c.team_id) THEN 'seller'
      WHEN EXISTS (SELECT 1 FROM ${currentlyOffline}) THEN 'offline' END AS closure
    FROM app_release_route_claims c
    JOIN app_release_public_surfaces s ON s.public_surface_id=c.public_surface_id
    WHERE c.route_key=? AND c.stable_route=? AND c.state='held' AND s.authority_kind='customer'`,
    )
    .bind(publicRouteKey(input.route), input.route)
    .first();
  return row === null
    ? null
    : Schema.decodeUnknownSync(
        Schema.Struct({
          closure: Schema.NullOr(Schema.Literals(["seller", "offline"])),
        }),
      )(row).closure;
}

/** A platform artifact keeps its public mount; a customer claim never qualifies. */
export async function platformD1PublicRoute(
  database: AppReleaseD1Database,
  input: { appId: string; stableRoute: string },
): Promise<boolean> {
  const row = await database
    .prepare(
      `SELECT s.app_id FROM app_release_public_surfaces s
    JOIN app_release_platform_routes p ON p.app_id=s.app_id AND p.stable_route=s.stable_route
    JOIN app_release_route_claims c ON c.public_surface_id=s.public_surface_id
    WHERE s.app_id=? AND s.stable_route=? AND c.route_key=? AND c.stable_route=s.stable_route
      AND c.state='held' AND s.authority_kind='platform'`,
    )
    .bind(input.appId, input.stableRoute, publicRouteKey(input.stableRoute))
    .first();
  if (row === null) return false;
  Schema.decodeUnknownSync(Schema.Struct({ app_id: Schema.String }))(row);
  return true;
}
