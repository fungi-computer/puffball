import { createHash } from "node:crypto";
import type { SiteMutationRequest } from "../site-publication.js";
import { reportFailure } from "./failure.js";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  issuePublicSurfaceId,
  parseAppId,
  parsePublicSurfaceId,
  parseReleaseId,
  parseStableRoute,
} from "../index.js";
import {
  appIdentityCodec,
  appReleaseIdentityCodec,
  sha256DigestSchema,
} from "./app-release-schema.js";
import {
  publicSurfaceIdSchema,
  appIdSchema,
  stableRouteSchema,
  releaseIdSchema,
} from "./app-release-schema.js";
import {
  SitePublicationError,
  siteOpenedNotice,
  siteTrafficDay,
} from "../site-publication.js";
import { closeSiteFiles } from "./closed-site-files.js";
import { insertPublicSurfaceSql } from "./public-route-sql.js";
import { publicRouteKey } from "../public-route-policy.js";
import type { AppReleaseD1Database } from "../cloudflare.js";
import type {
  AppTransitionId,
  PublicSurface,
  ReleaseId,
  Sha256Digest,
} from "./app-release-contract.js";

const deliverySchema = Schema.Struct({
  public_surface_id: publicSurfaceIdSchema,
  app_id: appIdSchema,
  stable_route: stableRouteSchema,
  publisher_team_id: Schema.String,
  site_name: Schema.String,
  site_revision: Schema.Number,
  site_visibility: Schema.Literals(["public", "unlisted", "private"]),
  release_id: releaseIdSchema,
  site_link_digest: Schema.NullOr(sha256DigestSchema),
});
const ownerSchema = Schema.Struct({
  app_id: appIdSchema,
  publisher_team_id: Schema.String,
  stable_route: stableRouteSchema,
});
/** One current, eligible Site selection, read in one native snapshot. */
export type SiteDelivery = Readonly<{
  public_surface_id: PublicSurface["publicSurfaceId"];
  app_id: PublicSurface["appId"];
  stable_route: PublicSurface["stableRoute"];
  publisher_team_id: string;
  site_name: string;
  site_revision: number;
  site_visibility: "public" | "unlisted" | "private";
  release_id: ReleaseId;
  site_link_digest: Sha256Digest | null;
}>;
const siteRecordSchema = Schema.Struct({
  ...deliverySchema.fields,
  release_id: Schema.NullOr(releaseIdSchema),
  site_deleted: Schema.Literals([0, 1]),
  site_link_sealed: Schema.NullOr(Schema.String),
});
/** Host-only Site state; its capability is encrypted, never plaintext. */
export type SiteRecord = Omit<SiteDelivery, "release_id"> &
  Readonly<{
    release_id: ReleaseId | null;
    site_deleted: 0 | 1;
    site_link_sealed: string | null;
  }>;
const readSiteSql = `SELECT s.public_surface_id,s.app_id,s.stable_route,s.publisher_team_id,s.site_name,
  s.site_revision,s.site_visibility,s.site_deleted,s.site_link_digest,s.site_link_sealed,
  (SELECT CASE WHEN EXISTS(SELECT 1 FROM app_release_selection_ready e WHERE e.public_surface_id=s.public_surface_id AND e.release_id=t.release_id) THEN t.release_id ELSE NULL END FROM app_release_transitions t WHERE t.public_surface_id=s.public_surface_id
   AND t.operation_kind IN ('promotion','rollback') ORDER BY t.sequence DESC LIMIT 1) AS release_id
  FROM app_release_public_surfaces s WHERE s.site_name IS NOT NULL`;

const overLimit = (total: number, limit: number | null) =>
  limit !== null && total >= limit;

/** Site Surface and immutable Release identity reserved by a request. */
export type SitePublicationReservation = Readonly<{
  surface: PublicSurface;
  releaseId: ReleaseId;
}>;
const rowSchema = Schema.Struct({
  public_surface_id: Schema.String,
  app_id: Schema.String,
  stable_route: Schema.String,
  site_name: Schema.String,
  publisher_team_id: Schema.String,
});
const surfaceOf = (
  row: Schema.Schema.Type<typeof rowSchema>,
): PublicSurface => ({
  publicSurfaceId: parsePublicSurfaceId(row.public_surface_id),
  appId: parseAppId(row.app_id),
  stableRoute: parseStableRoute(row.stable_route),
  site: { name: row.site_name },
});
/** A deleted Site keeps its name, so an old link never opens someone's new one. */
const nameClosed = () =>
  new SitePublicationError({ code: "denied", reason: "site_name_closed" });
const failure = (cause: unknown) => {
  if (cause instanceof SitePublicationError) return cause;
  reportFailure("sites.catalog", cause);
  return new SitePublicationError({ code: "unavailable" });
};

/** Who may open the Site once this publication's version is the one served. */
export type SitePromotion = Readonly<{
  teamId: string;
  actorId: string;
  siteId: string;
  /** Names this change in the Site's append-only operation receipts. */
  requestId: string;
  requestDigest: Sha256Digest;
  /** What the publication saw when it started. */
  seen: SiteDelivery["site_visibility"];
  visibility: SiteDelivery["site_visibility"];
  /** Used only when the Site isn't unlisted yet; a shared link never changes. */
  link: { digest: Sha256Digest; sealed: string } | null;
}>;

/**
 * Puts a Site's visibility in the same transaction as its promotion, so a
 * version is never served to more people than its publication asked for. A
 * publication may close the Site, or open it from the visibility it saw; it
 * can't undo someone else's closing.
 */
export function sitePromotionStatements(
  database: AppReleaseD1Database,
  site: SitePromotion,
) {
  const visibilities = ["public", "unlisted", "private"] as const;
  const from = visibilities.filter(
    (now) =>
      now === site.seen || siteOpenedNotice(now, site.visibility) === undefined,
  );
  const promoted =
    "EXISTS(SELECT 1 FROM app_release_transitions WHERE transition_id=? AND public_surface_id=?)";
  return {
    /** Joins the promotion's own conditions, where `e` is the selected Surface. */
    guard: {
      sql: `AND EXISTS(SELECT 1 FROM app_release_public_surfaces site WHERE site.public_surface_id=e.public_surface_id
        AND site.publisher_team_id=? AND site.site_visibility IN (SELECT value FROM json_each(?)))`,
      values: [site.teamId, JSON.stringify(from)],
    },
    /** Run after the promotion; both do nothing unless it was written. */
    follow: (transitionId: AppTransitionId) => [
      database
        .prepare(
          `UPDATE app_release_public_surfaces SET site_visibility=?,
            site_link_digest=CASE WHEN ?<>'unlisted' THEN NULL WHEN site_visibility='unlisted' THEN site_link_digest ELSE ? END,
            site_link_sealed=CASE WHEN ?<>'unlisted' THEN NULL WHEN site_visibility='unlisted' THEN site_link_sealed ELSE ? END,
            site_revision=site_revision+1,site_last_request=?
          WHERE public_surface_id=? AND publisher_team_id=? AND ${promoted}`,
        )
        .bind(
          site.visibility,
          site.visibility,
          site.link?.digest ?? null,
          site.visibility,
          site.link?.sealed ?? null,
          site.requestId,
          site.siteId,
          site.teamId,
          transitionId,
          site.siteId,
        ),
      database
        .prepare(
          `INSERT INTO app_release_site_operations(team_id,request_id,public_surface_id,request_digest,actor_id)
          SELECT ?,?,?,?,? WHERE ${promoted}`,
        )
        .bind(
          site.teamId,
          site.requestId,
          site.siteId,
          site.requestDigest,
          site.actorId,
          transitionId,
          site.siteId,
        ),
    ],
  };
}

/** The readable label is stored as the route, the secret one only as a digest. */
const labelKeys = (label: string) => [
  `/${label}`,
  `sha256:${createHash("sha256").update(label).digest("hex")}`,
];

/** Native reservation only. Releases and promotions still use the catalog owner. */
export function createD1SitePublications(database: AppReleaseD1Database) {
  return {
    /** Current Site selection only; ordinary and historical App routes grant no Site access. */
    delivery(
      input:
        | { kind: "host"; label: string }
        | { kind: "surface"; siteId: string }
        | { kind: "private"; label: string },
    ): Effect.Effect<SiteDelivery | null, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const clauses = {
            // Only after the caller checked who asks.
            private: "s.stable_route=? AND s.site_visibility='private'",
            // App Invocation re-admits a host-selected Site by identity and revision.
            surface: "s.public_surface_id=?",
            // The readable label opens a public Site; only the secret one, kept
            // as a digest, opens an unlisted Site. Any other label finds nothing.
            host: `((s.stable_route=? AND s.site_visibility='public')
              OR (s.site_link_digest=? AND s.site_visibility='unlisted'))`,
          };
          const keys =
            input.kind === "surface"
              ? [input.siteId]
              : labelKeys(input.label).slice(0, input.kind === "host" ? 2 : 1);
          const match = clauses[input.kind];
          const row = await database
            .prepare(
              `SELECT s.public_surface_id,s.app_id,s.stable_route,s.publisher_team_id,
            s.site_name,s.site_revision,s.site_visibility,s.site_link_digest,t.release_id
            FROM app_release_public_surfaces s
            JOIN app_release_route_claims c ON c.public_surface_id=s.public_surface_id AND c.state='held'
            JOIN app_release_transitions t ON t.public_surface_id=s.public_surface_id AND t.operation_kind IN ('promotion','rollback')
              AND t.sequence=(SELECT MAX(latest.sequence) FROM app_release_transitions latest WHERE latest.public_surface_id=s.public_surface_id AND latest.operation_kind IN ('promotion','rollback'))
            JOIN app_release_selection_ready e ON e.public_surface_id=s.public_surface_id AND e.release_id=t.release_id
            WHERE ${match} AND s.site_name IS NOT NULL AND s.site_deleted=0`,
            )
            .bind(...keys)
            .first();
          return row === null
            ? null
            : Schema.decodeUnknownSync(deliverySchema)(row);
        },
      });
    },
    /** The Site an operator names by its address, whoever may open it now. */
    owner(
      label: string,
    ): Effect.Effect<
      Pick<
        SiteDelivery,
        "app_id" | "publisher_team_id" | "stable_route"
      > | null,
      SitePublicationError
    > {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const row = await database
            .prepare(
              `SELECT app_id,publisher_team_id,stable_route FROM app_release_public_surfaces
              WHERE site_name IS NOT NULL AND (stable_route=? OR site_link_digest=?)`,
            )
            .bind(...labelKeys(label))
            .first();
          return row === null
            ? null
            : Schema.decodeUnknownSync(ownerSchema)(row);
        },
      });
    },
    /**
     * Count one visitor request for the Site's UTC day in a single statement
     * and return the day's count. Null means `limit` is already spent and
     * nothing was counted; a null `limit` always counts.
     */
    admitTraffic(input: {
      siteId: string;
      now: number;
      limit: number | null;
    }): Effect.Effect<number | null, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const row = await database
            .prepare(
              `INSERT INTO app_release_site_traffic(public_surface_id,day,requests) VALUES(?,?,1)
              ON CONFLICT(public_surface_id,day) DO UPDATE SET requests=requests+1 WHERE requests<?
              RETURNING requests`,
            )
            .bind(
              input.siteId,
              siteTrafficDay(input.now),
              input.limit ?? Number.MAX_SAFE_INTEGER,
            )
            .first();
          return row === null
            ? null
            : Schema.decodeUnknownSync(
                Schema.Struct({ requests: Schema.Number }),
              )(row).requests;
        },
      });
    },
    /** Page views counted on `now`'s UTC day for each Site, in one query; a Site with none is absent. */
    traffic(
      siteIds: readonly string[],
      now: number,
    ): Effect.Effect<ReadonlyMap<string, number>, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          if (siteIds.length === 0) return new Map<string, number>();
          const rows = await database
            .prepare(
              `SELECT public_surface_id,requests FROM app_release_site_traffic WHERE day=? AND public_surface_id IN (SELECT value FROM json_each(?))`,
            )
            // One parameter: D1 takes at most 100, and a Team may have more Sites.
            .bind(siteTrafficDay(now), JSON.stringify(siteIds))
            .all();
          if (!rows.success) throw new Error("Site traffic unavailable");
          return new Map(
            Schema.decodeUnknownSync(
              Schema.Array(
                Schema.Struct({
                  public_surface_id: Schema.String,
                  requests: Schema.Number,
                }),
              ),
            )(rows.results).map((row) => [row.public_surface_id, row.requests]),
          );
        },
      });
    },
    /** Drop daily counts older than `keepDays` UTC days; billing never reads them. */
    pruneTraffic(
      now: number,
      keepDays: number,
    ): Effect.Effect<void, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          await database
            .prepare("DELETE FROM app_release_site_traffic WHERE day<?")
            .bind(siteTrafficDay(now - keepDays * 24 * 60 * 60 * 1000))
            .run();
        },
      });
    },
    /** A Team-scoped administrative read; deleted names remain tombstones. */
    read(
      teamId: string,
      siteId: string,
    ): Effect.Effect<SiteRecord | null, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const row = await database
            .prepare(
              readSiteSql +
                " AND s.publisher_team_id=? AND s.public_surface_id=?",
            )
            .bind(teamId, siteId)
            .first();
          return row === null
            ? null
            : Schema.decodeUnknownSync(siteRecordSchema)(row);
        },
      });
    },
    /** Active reservations and published Sites, bounded by the native Team cap. */
    list(
      teamId: string,
    ): Effect.Effect<readonly SiteRecord[], SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const rows = await database
            .prepare(
              readSiteSql +
                " AND s.publisher_team_id=? AND s.site_deleted=0 ORDER BY s.site_name",
            )
            .bind(teamId)
            .all();
          if (!rows.success) throw new Error("Site listing unavailable");
          return Schema.decodeUnknownSync(Schema.Array(siteRecordSchema))(
            rows.results,
          );
        },
      });
    },
    /** CAS plus append-only receipt is one D1 transaction. Retries never reissue an old capability. */
    mutate(input: {
      teamId: string;
      actorId: string;
      operation: SiteMutationRequest;
      requestDigest: Sha256Digest;
      link: { digest: Sha256Digest; sealed: string } | null;
    }): Effect.Effect<SiteRecord, SitePublicationError> {
      return Effect.gen(function* () {
        const operation = input.operation;
        const sites = createD1SitePublications(database);
        const before = yield* sites.read(input.teamId, operation.siteId);
        if (before === null)
          return yield* Effect.fail(
            new SitePublicationError({ code: "denied" }),
          );
        const receipt = () =>
          database
            .prepare(
              "SELECT request_digest,public_surface_id FROM app_release_site_operations WHERE team_id=? AND request_id=?",
            )
            .bind(input.teamId, operation.requestId)
            .first();
        const readReceipt = () =>
          Effect.tryPromise({ catch: failure, try: receipt });
        const matches = (raw: unknown) => {
          const row = Schema.decodeUnknownSync(
            Schema.Struct({
              request_digest: Schema.String,
              public_surface_id: Schema.String,
            }),
          )(raw);
          if (
            row.request_digest !== input.requestDigest ||
            row.public_surface_id !== operation.siteId
          )
            throw new SitePublicationError({ code: "conflict" });
        };
        const prior = yield* readReceipt();
        if (prior !== null) {
          yield* Effect.try({
            try: () => {
              matches(prior);
            },
            catch: failure,
          });
          return before;
        }
        if (before.site_deleted === 1 && operation.kind !== "delete")
          return yield* Effect.fail(
            new SitePublicationError({ code: "denied" }),
          );
        if (
          operation.kind === "visibility" &&
          operation.from !== before.site_visibility
        )
          return yield* Effect.fail(
            new SitePublicationError({ code: "conflict" }),
          );
        if (
          operation.kind === "rotate" &&
          before.site_visibility !== "unlisted"
        )
          return yield* Effect.fail(
            new SitePublicationError({ code: "invalid" }),
          );
        const visibility =
          operation.kind === "visibility"
            ? operation.visibility
            : before.site_visibility;
        const link =
          operation.kind === "delete" || visibility !== "unlisted"
            ? null
            : input.link;
        if (
          operation.kind !== "delete" &&
          visibility === "unlisted" &&
          link === null
        )
          return yield* Effect.fail(
            new SitePublicationError({ code: "unavailable" }),
          );
        yield* Effect.tryPromise({
          catch: failure,
          try: async () => {
            const results = await database.batch([
              database
                .prepare(
                  `UPDATE app_release_public_surfaces SET site_visibility=?,site_deleted=?,site_link_digest=?,site_link_sealed=?,site_revision=site_revision+1,site_last_request=?
              WHERE public_surface_id=? AND publisher_team_id=? AND site_revision=? AND (site_deleted=0 OR ?=1)
              AND NOT EXISTS(SELECT 1 FROM app_release_site_operations WHERE team_id=? AND request_id=?)`,
                )
                .bind(
                  visibility,
                  operation.kind === "delete" ? 1 : 0,
                  link?.digest ?? null,
                  link?.sealed ?? null,
                  operation.requestId,
                  operation.siteId,
                  input.teamId,
                  before.site_revision,
                  operation.kind === "delete" ? 1 : 0,
                  input.teamId,
                  operation.requestId,
                ),
              database
                .prepare(
                  `INSERT INTO app_release_site_operations(team_id,request_id,public_surface_id,request_digest,actor_id)
              SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM app_release_public_surfaces WHERE public_surface_id=? AND publisher_team_id=? AND site_last_request=?) ON CONFLICT DO NOTHING`,
                )
                .bind(
                  input.teamId,
                  operation.requestId,
                  operation.siteId,
                  input.requestDigest,
                  input.actorId,
                  operation.siteId,
                  input.teamId,
                  operation.requestId,
                ),
              closeSiteFiles(database, operation.siteId, Date.now()),
            ]);
            if (results.length !== 3 || results.some((row) => !row.success))
              throw new Error("Site mutation unavailable");
          },
        });
        const committed = yield* readReceipt();
        if (committed === null)
          return yield* Effect.fail(
            new SitePublicationError({ code: "conflict" }),
          );
        yield* Effect.try({
          try: () => {
            matches(committed);
          },
          catch: failure,
        });
        const after = yield* sites.read(input.teamId, operation.siteId);
        if (after === null)
          return yield* Effect.fail(
            new SitePublicationError({ code: "denied" }),
          );
        return after;
      });
    },
    /** Refuse a new Team/name before capture; reserve still enforces the cap atomically. */
    checkCapacity(input: {
      teamId: string;
      name: string;
      limit: number | null;
    }): Effect.Effect<void, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const row = Schema.decodeUnknownSync(
            Schema.Struct({
              existing: Schema.Number,
              deleted: Schema.Number,
              total: Schema.Number,
            }),
          )(
            await database
              .prepare(
                `SELECT EXISTS(SELECT 1 FROM app_release_public_surfaces WHERE publisher_team_id=? AND site_name=?) AS existing,
              EXISTS(SELECT 1 FROM app_release_public_surfaces WHERE publisher_team_id=? AND site_name=? AND site_deleted=1) AS deleted,
              (SELECT count(*) FROM app_release_public_surfaces WHERE publisher_team_id=? AND site_name IS NOT NULL AND site_deleted=0) AS total`,
              )
              .bind(
                input.teamId,
                input.name,
                input.teamId,
                input.name,
                input.teamId,
              )
              .first(),
          );
          if (row.deleted === 1) throw nameClosed();
          if (row.existing === 0 && overLimit(row.total, input.limit))
            throw new SitePublicationError({ code: "limit" });
        },
      });
    },
    /** Read a completed request without rereading Computer output or R2 objects. */
    completed(input: {
      teamId: string;
      requestId: string;
      intentDigest: Sha256Digest;
    }): Effect.Effect<SitePublicationReservation | null, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const found = await database
            .prepare(
              `SELECT s.*,p.release_id,p.intent_digest,
          EXISTS(SELECT 1 FROM app_release_transitions t WHERE t.operation_kind='promotion' AND t.public_surface_id=p.public_surface_id AND t.release_id=p.release_id) AS published
          FROM app_release_site_publications p JOIN app_release_public_surfaces s ON s.public_surface_id=p.public_surface_id
          WHERE p.team_id=? AND p.request_id=?`,
            )
            .bind(input.teamId, input.requestId)
            .first();
          if (found === null) return null;
          const row = Schema.decodeUnknownSync(
            Schema.Struct({
              ...rowSchema.fields,
              release_id: Schema.String,
              intent_digest: Schema.String,
              published: Schema.Literals([0, 1]),
            }),
          )(found);
          if (row.intent_digest !== input.intentDigest)
            throw new SitePublicationError({ code: "conflict" });
          return row.published === 0
            ? null
            : {
                surface: surfaceOf(row),
                releaseId: parseReleaseId(row.release_id),
              };
        },
      });
    },
    /** Atomically reserve a Team/name Surface and the request's immutable Release identity. */
    reserve(input: {
      teamId: string;
      actorId: string;
      name: string;
      requestId: string;
      inputDigest: Sha256Digest;
      intentDigest: Sha256Digest;
      limit: number | null;
      /** The addresses a new Site may take, best first; it keeps the one it gets. */
      labels: readonly string[];
    }): Effect.Effect<SitePublicationReservation, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const prior = await database
            .prepare(
              `SELECT input_digest FROM app_release_site_publications WHERE team_id=? AND request_id=?`,
            )
            .bind(input.teamId, input.requestId)
            .first();
          if (
            prior !== null &&
            Schema.decodeUnknownSync(
              Schema.Struct({ input_digest: Schema.String }),
            )(prior).input_digest !== input.inputDigest
          )
            throw new SitePublicationError({ code: "conflict" });
          const tombstone = await database
            .prepare(
              "SELECT 1 FROM app_release_public_surfaces WHERE publisher_team_id=? AND site_name=? AND site_deleted=1",
            )
            .bind(input.teamId, input.name)
            .first();
          if (tombstone !== null) throw nameClosed();
          // D1 batch is atomic. A concurrent publication of the same name sees
          // the first Surface; it cannot leave a second, orphaned App behind.
          // An address belongs to whoever took it first, deleted Sites included:
          // without the App row every later statement refuses.
          const statementsFor = (label: string) => {
            const appId = parseAppId(appIdentityCodec.generate());
            const surfaceId = issuePublicSurfaceId();
            const route = parseStableRoute(`/${label}`);
            return [
              database
                .prepare(
                  `INSERT INTO app_release_apps(app_id)
            SELECT ? WHERE EXISTS(SELECT 1 FROM app_release_route_policy WHERE singleton=1) AND NOT EXISTS(SELECT 1 FROM app_release_public_surfaces WHERE (publisher_team_id=? AND site_name=?) OR route_key=?)
            AND (SELECT count(*) FROM app_release_public_surfaces WHERE publisher_team_id=? AND site_name IS NOT NULL AND site_deleted=0) < ?
            AND NOT EXISTS(SELECT 1 FROM app_release_site_publications WHERE team_id=? AND request_id=?)
            ON CONFLICT DO NOTHING`,
                )
                .bind(
                  appId,
                  input.teamId,
                  input.name,
                  publicRouteKey(route),
                  input.teamId,
                  input.limit ?? Number.MAX_SAFE_INTEGER,
                  input.teamId,
                  input.requestId,
                ),
              database
                .prepare(
                  `INSERT INTO app_release_team_publishers(app_id,team_id,source_provider,source_repository,source_branch)
              SELECT app_id,?,'captured-output',NULL,NULL FROM app_release_apps WHERE app_id=? ON CONFLICT DO NOTHING`,
                )
                .bind(input.teamId, appId),
              database
                .prepare(insertPublicSurfaceSql)
                .bind(
                  surfaceId,
                  appId,
                  route,
                  publicRouteKey(route),
                  input.teamId,
                  input.actorId,
                  "customer",
                  `site:${surfaceId}`,
                  input.name,
                ),
              database
                .prepare(
                  `INSERT INTO app_release_site_publications(team_id,request_id,public_surface_id,release_id,input_digest,intent_digest)
              VALUES (?,?,(SELECT public_surface_id FROM app_release_public_surfaces WHERE publisher_team_id=? AND site_name=? AND site_deleted=0),?,?,?)
              ON CONFLICT(team_id,request_id) DO NOTHING`,
                )
                .bind(
                  input.teamId,
                  input.requestId,
                  input.teamId,
                  input.name,
                  parseReleaseId(appReleaseIdentityCodec.generate()),
                  input.inputDigest,
                  input.intentDigest,
                ),
            ];
          };
          for (const [index, label] of input.labels.entries())
            try {
              const statements = statementsFor(label);
              const batch = await database.batch(statements);
              if (
                batch.length !== statements.length ||
                batch.some((row) => !row.success)
              )
                throw new SitePublicationError({ code: "unavailable" });
              break;
            } catch (cause) {
              const conflict = await database
                .prepare(
                  "SELECT input_digest FROM app_release_site_publications WHERE team_id=? AND request_id=?",
                )
                .bind(input.teamId, input.requestId)
                .first();
              if (
                conflict !== null &&
                Schema.decodeUnknownSync(
                  Schema.Struct({ input_digest: Schema.String }),
                )(conflict).input_digest !== input.inputDigest
              )
                throw new SitePublicationError({ code: "conflict" });
              const count = Schema.decodeUnknownSync(
                Schema.Struct({ total: Schema.Number }),
              )(
                await database
                  .prepare(
                    "SELECT count(*) AS total FROM app_release_public_surfaces WHERE publisher_team_id=? AND site_name IS NOT NULL AND site_deleted=0",
                  )
                  .bind(input.teamId)
                  .first(),
              );
              if (overLimit(count.total, input.limit))
                throw new SitePublicationError({ code: "limit" });
              if (index === input.labels.length - 1) throw cause;
            }
          const reserved = await database
            .prepare(
              `SELECT s.*,p.release_id,p.input_digest FROM app_release_site_publications p JOIN app_release_public_surfaces s ON s.public_surface_id=p.public_surface_id WHERE p.team_id=? AND p.request_id=?`,
            )
            .bind(input.teamId, input.requestId)
            .first();
          const receipt = Schema.decodeUnknownSync(
            Schema.Struct({
              ...rowSchema.fields,
              release_id: Schema.String,
              input_digest: Schema.String,
            }),
          )(reserved);
          if (
            receipt.site_name !== input.name ||
            receipt.input_digest !== input.inputDigest
          )
            throw new SitePublicationError({ code: "conflict" });
          return {
            surface: surfaceOf(receipt),
            releaseId: parseReleaseId(receipt.release_id),
          };
        },
      });
    },
  };
}
