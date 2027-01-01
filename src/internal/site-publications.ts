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
} from "./app-release-schema.js";
import {
  appIdSchema,
  stableRouteSchema,
  releaseIdSchema,
} from "./app-release-schema.js";
import {
  SitePublicationError,
  siteOpenedNotice,
  siteTrafficDay,
} from "../site-publication.js";
import {
  siteVersionStatements,
  type SiteVersionDetails,
} from "./site-versions.js";
import {
  siteAudienceSchema,
  siteAudienceSql,
  siteDeliverySchema,
  siteOpensForSql,
  type SiteDelivery,
} from "./site-delivery.js";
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

const ownerSchema = Schema.Struct({
  app_id: appIdSchema,
  publisher_team_id: Schema.String,
  stable_route: stableRouteSchema,
  site_name: Schema.String,
  release_id: Schema.NullOr(releaseIdSchema),
});
/** What an operator needs to know about a Site someone reported. */
type SiteOwner = Schema.Schema.Type<typeof ownerSchema>;
const siteRecordSchema = Schema.Struct({
  ...siteDeliverySchema.fields,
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
/** The Release a Site serves now, or null when it serves none. */
const liveReleaseSql = `(SELECT CASE WHEN EXISTS(SELECT 1 FROM app_release_selection_ready e WHERE e.public_surface_id=s.public_surface_id AND e.release_id=t.release_id) THEN t.release_id ELSE NULL END FROM app_release_transitions t WHERE t.public_surface_id=s.public_surface_id
   AND t.operation_kind IN ('promotion','rollback') ORDER BY t.sequence DESC LIMIT 1)`;
const readSiteSql = `SELECT s.public_surface_id,s.app_id,s.stable_route,s.publisher_team_id,s.site_name,
  s.site_revision,${siteAudienceSql("s")} AS site_visibility,s.site_deleted,s.site_link_digest,s.site_link_sealed,
  ${liveReleaseSql} AS release_id
  FROM app_release_public_surfaces s WHERE s.site_name IS NOT NULL`;

const keptSiteSchema = Schema.Struct({
  public_surface_id: Schema.String,
  site_member: Schema.String,
  made_at: Schema.NullOr(Schema.Number),
  release_id: Schema.NullOr(releaseIdSchema),
});
/** One member's own Site, without its name or title. */
export type KeptSite = Readonly<{
  public_surface_id: string;
  site_member: string;
  /** Null for a Site from before versions. */
  made_at: number | null;
  /** The version it serves now, for an operator to withdraw; null for none. */
  release_id: ReleaseId | null;
}>;

const overLimit = (total: number, limit: number | null) =>
  limit !== null && total >= limit;

/** The Team's Sites that anyone can open now; `?` is the Team. */
const publicSitesSql = `(SELECT count(*) FROM app_release_public_surfaces o WHERE o.publisher_team_id=?
  AND o.site_name IS NOT NULL AND o.site_deleted=0 AND o.site_visibility='public'
  AND EXISTS(SELECT 1 FROM app_release_route_claims c WHERE c.public_surface_id=o.public_surface_id AND c.state='held'))`;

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
/** One member's Site is not another's to publish over, nor to hear more about. */
const nameTaken = (name: string) =>
  new SitePublicationError({
    code: "denied",
    detail: `This Team already uses the name ${name} for a page you can't open. Publish under another name.`,
  });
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
  /** Null keeps who may open it, and its link, as they are at that moment. */
  visibility: Exclude<SiteDelivery["site_visibility"], "member"> | null;
  /** Whom the publication is for: it may not reach a page someone else keeps. */
  asker: string | null;
  /** How many Sites of the Team may be public; null when no number holds. */
  publicSiteLimit: number | null;
  /** Used only when the Site isn't unlisted yet; a shared link never changes. */
  link: { digest: Sha256Digest; sealed: string } | null;
  /** What this publication's numbered version says about itself. */
  version: SiteVersionDetails;
  /** The publication's own request, whose unfinished update ends here. */
  publicationId: string;
}>;

/**
 * Puts a Site's visibility in the same transaction as its promotion, so a
 * version is never served to more people than its publication asked for. A
 * publication may close the Site, or open it from the visibility it saw; it
 * can't undo someone else's closing. One that asked for nothing changes nothing.
 */
export function sitePromotionStatements(
  database: AppReleaseD1Database,
  site: SitePromotion,
) {
  const from = siteAudienceSchema.literals.filter(
    (now) =>
      site.visibility === null ||
      now === site.seen ||
      siteOpenedNotice(now, site.visibility) === undefined,
  );
  const promoted =
    "EXISTS(SELECT 1 FROM app_release_transitions WHERE transition_id=? AND public_surface_id=?)";
  return {
    /** Joins the promotion's own conditions, where `e` is the selected Surface. */
    guard: {
      sql: `AND EXISTS(SELECT 1 FROM app_release_public_surfaces s WHERE s.public_surface_id=e.public_surface_id
        AND s.publisher_team_id=? AND ${siteAudienceSql("s")} IN (SELECT value FROM json_each(?)) AND ${siteOpensForSql}
        AND ((e.already_held=1 AND s.site_visibility='public') OR ${publicSitesSql}<?))`,
      values: [
        site.teamId,
        JSON.stringify(from),
        site.asker,
        site.teamId,
        // Only a public Site takes one of the places.
        (site.visibility === "public" ? site.publicSiteLimit : null) ??
          Number.MAX_SAFE_INTEGER,
      ],
    },
    /** Run after the promotion; they do nothing unless it was written. */
    follow: (transitionId: AppTransitionId) => [
      database
        .prepare(
          `UPDATE app_release_public_surfaces SET site_visibility=COALESCE(?,site_visibility),
            site_member=CASE WHEN ? IS NULL THEN site_member ELSE NULL END,
            site_link_digest=CASE WHEN COALESCE(?,site_visibility)<>'unlisted' THEN NULL WHEN site_visibility='unlisted' THEN site_link_digest ELSE ? END,
            site_link_sealed=CASE WHEN COALESCE(?,site_visibility)<>'unlisted' THEN NULL WHEN site_visibility='unlisted' THEN site_link_sealed ELSE ? END,
            site_revision=site_revision+1,site_last_request=?
          WHERE public_surface_id=? AND publisher_team_id=? AND ${promoted}`,
        )
        .bind(
          site.visibility,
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
      ...siteVersionStatements(
        database,
        site.siteId,
        site.publicationId,
        site.version,
        transitionId,
      ),
    ],
  };
}

/** Written over the member of a deleted Site: null would make it the Team's. */
const erasedMember = "erased";

/**
 * Deletes every Site that only this person could open, in whichever Team, and
 * their id on it. Run it once they are in no Team any more; the files follow
 * seven days later, as for any deleted Site.
 */
export const eraseMemberSites = (
  database: AppReleaseD1Database,
  memberId: string,
  now: number,
) => {
  const theirs =
    "SELECT public_surface_id FROM app_release_public_surfaces WHERE site_member=?";
  return [
    database
      .prepare(
        `UPDATE app_release_public_surfaces SET site_deleted=1,site_revision=site_revision+1 WHERE public_surface_id IN (${theirs}) AND site_deleted=0`,
      )
      .bind(memberId),
    closeSiteFiles(database, { sql: theirs, values: [memberId] }, now),
    database
      .prepare(
        "UPDATE app_release_public_surfaces SET site_member=? WHERE site_member=?",
      )
      .bind(erasedMember, memberId),
  ];
};

/** How many Sites still name this person as the only one who may open them. */
export async function countMemberSites(
  database: AppReleaseD1Database,
  memberId: string,
): Promise<number> {
  const row = await database
    .prepare(
      "SELECT count(*) AS sites FROM app_release_public_surfaces WHERE site_member=?",
    )
    .bind(memberId)
    .first();
  return Schema.decodeUnknownSync(Schema.Struct({ sites: Schema.Number }))(row)
    .sites;
}

/** The readable label is stored as the route, the secret one only as a digest. */
const labelKeys = (label: string) => [
  `/${label}`,
  `sha256:${createHash("sha256").update(label).digest("hex")}`,
];

/** How a request names a Site: by its address, its id, or for one member. */
export type SiteLookup =
  | Readonly<{ kind: "host"; label: string }>
  | Readonly<{ kind: "surface"; siteId: string }>
  | Readonly<{ kind: "private"; label: string; asker: string }>;
function deliveryKeys(input: SiteLookup): readonly string[] {
  switch (input.kind) {
    case "surface":
      return [input.siteId];
    case "host":
      return labelKeys(input.label);
    case "private":
      return [`/${input.label}`, input.asker];
  }
}

/** Native reservation only. Releases and promotions still use the catalog owner. */
export function createD1SitePublications(database: AppReleaseD1Database) {
  return {
    /** One capacity decision per Billing freeze. This transaction meets the
     * reservation transaction below, including Sites not published yet. */
    removePackCapacity(
      input: Readonly<{
        teamId: string;
        packId: string;
        attemptRevision: number;
        revision: number;
        limit: number;
      }>,
    ): Effect.Effect<boolean, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          if (
            input.revision < input.attemptRevision ||
            input.attemptRevision <= 0 ||
            !Number.isSafeInteger(input.limit) ||
            input.limit < 0
          )
            throw new SitePublicationError({ code: "invalid" });
          await database.batch([
            database
              .prepare(
                `INSERT INTO app_release_site_pack_undos(team_id,pack_id,attempt_revision,removed)
              SELECT ?1,?2,?3,(SELECT count(*) FROM app_release_public_surfaces
                WHERE publisher_team_id=?1 AND site_name IS NOT NULL AND site_deleted=0)<=?4
              ON CONFLICT DO NOTHING`,
              )
              .bind(
                input.teamId,
                input.packId,
                input.attemptRevision,
                input.limit,
              ),
            database
              .prepare(
                `INSERT INTO app_release_site_capacity_fences(team_id,revision)
              SELECT ?1,?4 WHERE EXISTS(SELECT 1 FROM app_release_site_pack_undos
                WHERE team_id=?1 AND pack_id=?2 AND attempt_revision=?3 AND removed=1)
              ON CONFLICT(team_id) DO UPDATE SET revision=MAX(revision,excluded.revision)`,
              )
              .bind(
                input.teamId,
                input.packId,
                input.attemptRevision,
                input.revision,
              ),
          ]);
          const row = await database
            .prepare(
              "SELECT removed FROM app_release_site_pack_undos WHERE team_id=? AND pack_id=? AND attempt_revision=?",
            )
            .bind(input.teamId, input.packId, input.attemptRevision)
            .first();
          return (
            Schema.decodeUnknownSync(
              Schema.Struct({ removed: Schema.Literals([0, 1]) }),
            )(row).removed === 1
          );
        },
      });
    },
    /** Current Site selection only; ordinary and historical App routes grant no Site access. */
    delivery(
      input: SiteLookup,
    ): Effect.Effect<SiteDelivery | null, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const clauses = {
            // Only after the caller checked who asks.
            private: `s.stable_route=? AND s.site_visibility='private' AND ${siteOpensForSql}`,
            // App Invocation re-admits a host-selected Site by identity and revision.
            surface: "s.public_surface_id=?",
            // The readable label opens a public Site; only the secret one, kept
            // as a digest, opens an unlisted Site. Any other label finds nothing.
            host: `((s.stable_route=? AND s.site_visibility='public')
              OR (s.site_link_digest=? AND s.site_visibility='unlisted'))`,
          };
          const match = clauses[input.kind];
          const row = await database
            .prepare(
              `SELECT s.public_surface_id,s.app_id,s.stable_route,s.publisher_team_id,
            s.site_name,s.site_revision,${siteAudienceSql("s")} AS site_visibility,s.site_link_digest,t.release_id
            FROM app_release_public_surfaces s
            JOIN app_release_route_claims c ON c.public_surface_id=s.public_surface_id AND c.state='held'
            JOIN app_release_transitions t ON t.public_surface_id=s.public_surface_id AND t.operation_kind IN ('promotion','rollback')
              AND t.sequence=(SELECT MAX(latest.sequence) FROM app_release_transitions latest WHERE latest.public_surface_id=s.public_surface_id AND latest.operation_kind IN ('promotion','rollback'))
            JOIN app_release_selection_ready e ON e.public_surface_id=s.public_surface_id AND e.release_id=t.release_id
            WHERE ${match} AND s.site_name IS NOT NULL AND s.site_deleted=0
              AND NOT EXISTS(SELECT 1 FROM app_release_offline_teams o WHERE o.team_id=s.publisher_team_id)`,
            )
            .bind(...deliveryKeys(input))
            .first();
          return row === null
            ? null
            : Schema.decodeUnknownSync(siteDeliverySchema)(row);
        },
      });
    },
    /**
     * Take every Site of a Team offline, or bring them back. No Site, version or
     * link changes: while the Team is offline no visitor is given any of them,
     * whenever it was published.
     */
    setTeamOffline(input: {
      teamId: string;
      offline: boolean;
      now: number;
    }): Effect.Effect<void, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          await (
            input.offline
              ? database
                  .prepare(
                    "INSERT INTO app_release_offline_teams(team_id,since) VALUES(?,?) ON CONFLICT(team_id) DO NOTHING",
                  )
                  .bind(input.teamId, input.now)
              : database
                  .prepare(
                    "DELETE FROM app_release_offline_teams WHERE team_id=?",
                  )
                  .bind(input.teamId)
          ).run();
        },
      });
    },
    /** Since when a Team's Sites are offline, or null while they are served. */
    offlineSince(
      teamId: string,
    ): Effect.Effect<number | null, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const row = await database
            .prepare(
              "SELECT since FROM app_release_offline_teams WHERE team_id=?",
            )
            .bind(teamId)
            .first();
          return row === null
            ? null
            : Schema.decodeUnknownSync(Schema.Struct({ since: Schema.Number }))(
                row,
              ).since;
        },
      });
    },
    /** How many times a version of the Site went live. */
    promotions(siteId: string): Effect.Effect<number, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const row = await database
            .prepare(
              "SELECT count(*) AS total FROM app_release_transitions WHERE public_surface_id=? AND operation_kind='promotion'",
            )
            .bind(siteId)
            .first();
          return Schema.decodeUnknownSync(
            Schema.Struct({ total: Schema.Number }),
          )(row).total;
        },
      });
    },
    /** The Site an operator names by its address, whoever may open it now. */
    owner(
      label: string,
    ): Effect.Effect<SiteOwner | null, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const row = await database
            .prepare(
              `SELECT s.app_id,s.publisher_team_id,s.stable_route,s.site_name,
                ${liveReleaseSql} AS release_id
              FROM app_release_public_surfaces s
              WHERE s.site_name IS NOT NULL AND (s.stable_route=? OR s.site_link_digest=?)`,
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
    /** The Team's Site as `asker` may see it; deleted names remain tombstones. */
    read(
      teamId: string,
      siteId: string,
      asker: string | null,
    ): Effect.Effect<SiteRecord | null, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const row = await database
            .prepare(
              readSiteSql +
                ` AND s.publisher_team_id=? AND s.public_surface_id=? AND ${siteOpensForSql}`,
            )
            .bind(teamId, siteId, asker)
            .first();
          return row === null
            ? null
            : Schema.decodeUnknownSync(siteRecordSchema)(row);
        },
      });
    },
    /** Sites that only one member may open, for the host alone: whose they are, never what. */
    kept(
      teamId: string,
    ): Effect.Effect<readonly KeptSite[], SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const rows = await database
            .prepare(
              `SELECT s.public_surface_id,s.site_member,(SELECT v.created_at FROM app_release_site_versions v WHERE v.public_surface_id=s.public_surface_id AND v.number=1) AS made_at,
              ${liveReleaseSql} AS release_id
              FROM app_release_public_surfaces s WHERE s.publisher_team_id=? AND s.site_member IS NOT NULL AND s.site_deleted=0 ORDER BY s.public_surface_id`,
            )
            .bind(teamId)
            .all();
          if (!rows.success) throw new Error("Site listing unavailable");
          return Schema.decodeUnknownSync(Schema.Array(keptSiteSchema))(
            rows.results,
          );
        },
      });
    },
    /** Active reservations and published Sites `asker` may see, bounded by the native Team cap. */
    list(
      teamId: string,
      asker: string | null,
    ): Effect.Effect<readonly SiteRecord[], SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const rows = await database
            .prepare(
              readSiteSql +
                ` AND s.publisher_team_id=? AND s.site_deleted=0 AND ${siteOpensForSql} ORDER BY s.site_name`,
            )
            .bind(teamId, asker)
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
      /** Who the change is for; a Site made theirs alone becomes this member's. */
      asker: string | null;
      operation: SiteMutationRequest;
      requestDigest: Sha256Digest;
      link: { digest: Sha256Digest; sealed: string } | null;
      /** How many Sites of the Team may be public; null when no number holds. */
      publicSiteLimit: number | null;
    }): Effect.Effect<SiteRecord, SitePublicationError> {
      return Effect.gen(function* () {
        const operation = input.operation;
        const sites = createD1SitePublications(database);
        const before = yield* sites.read(
          input.teamId,
          operation.siteId,
          input.asker,
        );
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
        if (visibility === "member" && input.asker === null)
          return yield* Effect.fail(
            new SitePublicationError({ code: "invalid" }),
          );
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
        const publicPlace = sites.checkPublicPlace({
          teamId: input.teamId,
          name: before.site_name,
          limit: visibility === "public" ? input.publicSiteLimit : null,
        });
        yield* publicPlace;
        yield* Effect.tryPromise({
          catch: failure,
          try: async () => {
            const results = await database.batch([
              database
                .prepare(
                  `UPDATE app_release_public_surfaces SET site_visibility=?,site_member=?,site_deleted=?,site_link_digest=?,site_link_sealed=?,site_revision=site_revision+1,site_last_request=?
              WHERE public_surface_id=? AND publisher_team_id=? AND site_revision=? AND (site_deleted=0 OR ?=1)
              AND (site_visibility='public' OR ${publicSitesSql}<?)
              AND NOT EXISTS(SELECT 1 FROM app_release_site_operations WHERE team_id=? AND request_id=?)`,
                )
                .bind(
                  visibility === "member" ? "private" : visibility,
                  visibility === "member" ? input.asker : null,
                  operation.kind === "delete" ? 1 : 0,
                  link?.digest ?? null,
                  link?.sealed ?? null,
                  operation.requestId,
                  operation.siteId,
                  input.teamId,
                  before.site_revision,
                  operation.kind === "delete" ? 1 : 0,
                  input.teamId,
                  (visibility === "public" ? input.publicSiteLimit : null) ??
                    Number.MAX_SAFE_INTEGER,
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
              closeSiteFiles(
                database,
                { sql: "SELECT ?", values: [operation.siteId] },
                Date.now(),
              ),
            ]);
            if (results.length !== 3 || results.some((row) => !row.success))
              throw new Error("Site mutation unavailable");
          },
        });
        const committed = yield* readReceipt();
        // Another Site may have taken the last public place meanwhile.
        if (committed === null) yield* publicPlace;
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
        const after = yield* sites.read(
          input.teamId,
          operation.siteId,
          input.asker,
        );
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
      asker: string | null;
      limit: number | null;
    }): Effect.Effect<void, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          const row = Schema.decodeUnknownSync(
            Schema.Struct({
              existing: Schema.Number,
              deleted: Schema.Number,
              taken: Schema.Number,
              total: Schema.Number,
            }),
          )(
            await database
              .prepare(
                `SELECT EXISTS(SELECT 1 FROM app_release_public_surfaces WHERE publisher_team_id=? AND site_name=?) AS existing,
              EXISTS(SELECT 1 FROM app_release_public_surfaces WHERE publisher_team_id=? AND site_name=? AND site_deleted=1) AS deleted,
              EXISTS(SELECT 1 FROM app_release_public_surfaces s WHERE s.publisher_team_id=? AND s.site_name=? AND NOT ${siteOpensForSql}) AS taken,
              (SELECT count(*) FROM app_release_public_surfaces WHERE publisher_team_id=? AND site_name IS NOT NULL AND site_deleted=0) AS total`,
              )
              .bind(
                input.teamId,
                input.name,
                input.teamId,
                input.name,
                input.teamId,
                input.name,
                input.asker,
                input.teamId,
              )
              .first(),
          );
          if (row.deleted === 1) throw nameClosed();
          if (row.taken === 1) throw nameTaken(input.name);
          if (row.existing === 0 && overLimit(row.total, input.limit))
            throw new SitePublicationError({ code: "limit" });
        },
      });
    },
    /**
     * Refuse one more public Site: a new one, or one that fewer people can open
     * now. A Site that is public already keeps its place. The writes that open
     * a Site hold the same number.
     */
    checkPublicPlace(input: {
      teamId: string;
      name: string;
      limit: number | null;
    }): Effect.Effect<void, SitePublicationError> {
      return Effect.tryPromise({
        catch: failure,
        try: async () => {
          if (input.limit === null) return;
          const row = Schema.decodeUnknownSync(
            Schema.Struct({ held: Schema.Number, total: Schema.Number }),
          )(
            await database
              .prepare(
                `SELECT EXISTS(SELECT 1 FROM app_release_public_surfaces s JOIN app_release_route_claims c ON c.public_surface_id=s.public_surface_id AND c.state='held'
                  WHERE s.publisher_team_id=? AND s.site_name=? AND s.site_deleted=0 AND s.site_visibility='public') AS held,
                ${publicSitesSql} AS total`,
              )
              .bind(input.teamId, input.name, input.teamId)
              .first(),
          );
          if (row.held === 0 && overLimit(row.total, input.limit))
            throw new SitePublicationError({
              code: "limit",
              reason: "public_site_limit",
            });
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
      /** Who the publication is for; only they publish over a Site of their own. */
      asker: string | null;
      name: string;
      requestId: string;
      inputDigest: Sha256Digest;
      intentDigest: Sha256Digest;
      limit: number | null;
      /** The addresses a new Site may take, best first; it keeps the one it gets. */
      labels: readonly string[];
      /** Null for a host without Billing; it cannot bypass an existing fence. */
      capacityRevision: number | null;
    }): Effect.Effect<
      SitePublicationReservation &
        /** False when this request was here before. */
        Readonly<{ fresh: boolean }>,
      SitePublicationError
    > {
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
          const taken = await database
            .prepare(
              `SELECT 1 FROM app_release_public_surfaces s WHERE s.publisher_team_id=? AND s.site_name=? AND NOT ${siteOpensForSql}`,
            )
            .bind(input.teamId, input.name, input.asker)
            .first();
          if (taken !== null) throw nameTaken(input.name);
          // D1 batch is atomic. A concurrent publication of the same name sees
          // the first Surface; it cannot leave a second, orphaned App behind.
          // An address belongs to whoever took it first, deleted Sites included:
          // without the App row every later statement refuses.
          const releaseId = parseReleaseId(appReleaseIdentityCodec.generate());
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
            AND NOT EXISTS(SELECT 1 FROM app_release_site_capacity_fences
              WHERE team_id=? AND revision>COALESCE(?,0))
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
                  input.capacityRevision,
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
                  releaseId,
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
              const stale = await database
                .prepare(
                  "SELECT 1 FROM app_release_site_capacity_fences WHERE team_id=? AND revision>COALESCE(?,0)",
                )
                .bind(input.teamId, input.capacityRevision)
                .first();
              if (stale !== null)
                throw new SitePublicationError({
                  code: "limit",
                  reason: "site_allowance_changed",
                  detail:
                    "The Team's Site allowance changed. Publish again with a fresh allowance.",
                });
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
            fresh: receipt.release_id === releaseId,
          };
        },
      });
    },
  };
}
