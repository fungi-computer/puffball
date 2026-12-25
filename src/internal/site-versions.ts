import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { AppReleaseD1Database } from "../cloudflare.js";
import { SitePublicationError } from "../site-publication.js";
import type {
  AppTransitionId,
  PublicSurface,
  ReleaseId,
  Sha256Digest,
} from "./app-release-contract.js";
import {
  siteAudienceSql,
  siteDeliverySchema,
  siteOpensForSql,
  type SiteDelivery,
} from "./site-delivery.js";
import {
  publicSurfaceIdSchema,
  releaseIdSchema,
} from "./app-release-schema.js";
import { reportFailure } from "./failure.js";

const versionsAppendOnlySql = `CREATE TRIGGER app_release_site_versions_append_only BEFORE DELETE ON app_release_site_versions WHEN NOT EXISTS (SELECT 1 FROM app_release_erasure_scope e JOIN app_release_public_surfaces s ON s.app_id=e.app_id WHERE s.public_surface_id=OLD.public_surface_id) BEGIN SELECT RAISE(ABORT, 'Site versions are append-only'); END;`;

/**
 * `versions` numbers what a Site showed, one row for each promotion or going
 * back. `updates` holds only the newest attempt that is not live.
 */
export const siteVersionsSchemaSql = `CREATE TABLE app_release_site_versions (public_surface_id TEXT NOT NULL REFERENCES app_release_public_surfaces(public_surface_id), number INTEGER NOT NULL CHECK(number > 0), release_id TEXT NOT NULL, transition_id TEXT NOT NULL UNIQUE, went_back_to INTEGER CHECK(went_back_to < number), actor_kind TEXT NOT NULL CHECK(actor_kind IN ('agent','member')), actor_id TEXT NOT NULL, title TEXT, changed TEXT, agent_id TEXT, session_id TEXT, created_at INTEGER NOT NULL, PRIMARY KEY(public_surface_id, number), CHECK((agent_id IS NULL)=(session_id IS NULL))) STRICT;
CREATE TABLE app_release_site_updates (public_surface_id TEXT PRIMARY KEY REFERENCES app_release_public_surfaces(public_surface_id), request_id TEXT NOT NULL, actor_kind TEXT NOT NULL CHECK(actor_kind IN ('agent','member')), actor_id TEXT NOT NULL, started_at INTEGER NOT NULL, failure TEXT) STRICT;
CREATE TRIGGER app_release_site_versions_write_once BEFORE UPDATE ON app_release_site_versions BEGIN SELECT RAISE(ABORT, 'Site versions are write-once'); END;`;
/** Names the erasure scope, so it follows that table. */
export const siteVersionsErasureSql = versionsAppendOnlySql;

/** Who made a version, what they said about it, and where. */
export type SiteVersionDetails = Readonly<{
  actor: Readonly<{ kind: "agent" | "member"; id: string }>;
  title: string | null;
  changed: string | null;
  conversation: Readonly<{ agentId: string; sessionId: string }> | null;
  at: number;
}>;

/** Going back to an older version, as the person saw the Site. */
export type SiteGoingBack = Readonly<{
  teamId: string;
  siteId: string;
  requestId: string;
  requestDigest: Sha256Digest;
  version: number;
  live: number;
  actor: SiteVersionDetails["actor"];
  at: number;
}>;

const promoted =
  "EXISTS(SELECT 1 FROM app_release_transitions WHERE transition_id=? AND public_surface_id=?)";
const newest = (site: string) =>
  `(SELECT max(number) FROM app_release_site_versions WHERE public_surface_id=${site})`;

/** Number the version that this promotion made live, in the same transaction. */
export function siteVersionStatements(
  database: AppReleaseD1Database,
  siteId: string,
  requestId: string,
  version: SiteVersionDetails,
  transitionId: AppTransitionId,
) {
  return [
    database
      .prepare(
        `INSERT INTO app_release_site_versions(public_surface_id,number,release_id,transition_id,actor_kind,actor_id,title,changed,agent_id,session_id,created_at)
        SELECT t.public_surface_id,coalesce(${newest("t.public_surface_id")},0)+1,t.release_id,t.transition_id,?,?,?,?,?,?,?
        FROM app_release_transitions t WHERE t.transition_id=? AND t.public_surface_id=?`,
      )
      .bind(
        version.actor.kind,
        version.actor.id,
        version.title,
        version.changed,
        version.conversation?.agentId ?? null,
        version.conversation?.sessionId ?? null,
        version.at,
        transitionId,
        siteId,
      ),
    database
      .prepare(
        `DELETE FROM app_release_site_updates WHERE public_surface_id=? AND request_id=? AND ${promoted}`,
      )
      .bind(siteId, requestId, transitionId, siteId),
  ];
}

/**
 * Going back moves the Site to an older version's Release and adds a version
 * that says so. It happens only while the version the person saw is still live.
 */
export function siteGoingBackStatements(
  database: AppReleaseD1Database,
  back: SiteGoingBack,
) {
  return {
    guard: {
      sql: `AND EXISTS(SELECT 1 FROM app_release_public_surfaces s
          JOIN app_release_site_versions older ON older.public_surface_id=s.public_surface_id AND older.number=? AND older.release_id=e.release_id
          WHERE s.public_surface_id=e.public_surface_id AND s.publisher_team_id=? AND s.site_deleted=0
          AND ${siteOpensForSql} AND ${newest("s.public_surface_id")}=?)`,
      values: [
        back.version,
        back.teamId,
        // An Agent never goes back in a page only one member may open.
        back.actor.kind === "member" ? back.actor.id : null,
        back.live,
      ],
    },
    follow: (transitionId: AppTransitionId) => [
      database
        .prepare(
          `INSERT INTO app_release_site_versions(public_surface_id,number,release_id,transition_id,went_back_to,actor_kind,actor_id,title,created_at)
          SELECT t.public_surface_id,${newest("t.public_surface_id")}+1,t.release_id,t.transition_id,older.number,?,?,older.title,?
          FROM app_release_transitions t JOIN app_release_site_versions older ON older.public_surface_id=t.public_surface_id AND older.number=?
          WHERE t.transition_id=? AND t.public_surface_id=?`,
        )
        .bind(
          back.actor.kind,
          back.actor.id,
          back.at,
          back.version,
          transitionId,
          back.siteId,
        ),
      database
        .prepare(
          `UPDATE app_release_public_surfaces SET site_revision=site_revision+1,site_last_request=?
          WHERE public_surface_id=? AND ${promoted}`,
        )
        .bind(back.requestId, back.siteId, transitionId, back.siteId),
      database
        .prepare(
          `INSERT INTO app_release_site_operations(team_id,request_id,public_surface_id,request_digest,actor_id)
          SELECT ?,?,?,?,? WHERE ${promoted}`,
        )
        .bind(
          back.teamId,
          back.requestId,
          back.siteId,
          back.requestDigest,
          back.actor.id,
          transitionId,
          back.siteId,
        ),
    ],
  };
}

const versionKind = Schema.Literals(["static", "worker"]);
/** What a version is made of: files, or a Worker with its own code. */
export type SiteVersionKind = "static" | "worker";
/** Only a Worker's verified description has a backend. */
const kindSql =
  "CASE json_type(m.description_json,'$.backend') WHEN 'object' THEN 'worker' ELSE 'static' END";
const versionRow = Schema.Struct({
  public_surface_id: publicSurfaceIdSchema,
  number: Schema.Number,
  release_id: releaseIdSchema,
  went_back_to: Schema.NullOr(Schema.Number),
  actor_kind: Schema.Literals(["agent", "member"]),
  actor_id: Schema.String,
  title: Schema.NullOr(Schema.String),
  changed: Schema.NullOr(Schema.String),
  agent_id: Schema.NullOr(Schema.String),
  session_id: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  kind: versionKind,
});
/** One stored version of a Site. */
export type SiteVersionRecord = Readonly<{
  public_surface_id: PublicSurface["publicSurfaceId"];
  number: number;
  release_id: ReleaseId;
  went_back_to: number | null;
  actor_kind: "agent" | "member";
  actor_id: string;
  title: string | null;
  changed: string | null;
  agent_id: string | null;
  session_id: string | null;
  created_at: number;
  kind: SiteVersionKind;
}>;
const versionColumns = `v.public_surface_id,v.number,v.release_id,v.went_back_to,v.actor_kind,v.actor_id,v.title,v.changed,v.agent_id,v.session_id,v.created_at,${kindSql} AS kind`;
const versionTables =
  "app_release_site_versions v JOIN app_release_release_verification_metadata m ON m.release_id=v.release_id";

const updateRow = Schema.Struct({
  public_surface_id: publicSurfaceIdSchema,
  actor_kind: Schema.Literals(["agent", "member"]),
  actor_id: Schema.String,
  started_at: Schema.Number,
  failure: Schema.NullOr(Schema.String),
});
/** The newest attempt to publish a Site that is not live. */
export type SiteUpdateRecord = Readonly<{
  public_surface_id: PublicSurface["publicSurfaceId"];
  actor_kind: "agent" | "member";
  actor_id: string;
  started_at: number;
  failure: string | null;
}>;

const selectionRow = Schema.Struct({
  ...siteDeliverySchema.fields,
  number: Schema.Number,
  title: Schema.NullOr(Schema.String),
  live: Schema.Literals([0, 1]),
  kind: versionKind,
});
/** The exact Release of one version of a Site that is not deleted. */
export type SiteVersionSelection = SiteDelivery &
  Readonly<{
    number: number;
    live: boolean;
    /** The version's title, or the Site's name when it has none. */
    title: string;
    kind: SiteVersionKind;
  }>;

const failure = (cause: unknown) => {
  if (cause instanceof SitePublicationError) return cause;
  reportFailure("sites.versions", cause);
  return new SitePublicationError({ code: "unavailable" });
};
const attempt = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: failure });

/** Reads of a Team's Site versions. The caller has already proven the Team. */
export function createD1SiteVersions(database: AppReleaseD1Database) {
  const rows = async <A>(
    schema: Schema.Codec<A, unknown>,
    sql: string,
    ...values: readonly (string | number | null)[]
  ) => {
    const found = await database
      .prepare(sql)
      .bind(...values)
      .all();
    if (!found.success) throw new Error("Site versions unavailable");
    return found.results.map((row) => Schema.decodeUnknownSync(schema)(row));
  };
  return {
    /**
     * One version, or the live one for a null number, in one read. Null when the
     * Team has no such version, the Site is deleted, or its Release is withdrawn.
     */
    version(input: {
      teamId: string;
      siteId: string;
      /** Who asks; only that member gets a Site of their own. */
      asker: string | null;
      number: number | null;
    }): Effect.Effect<SiteVersionSelection | null, SitePublicationError> {
      return attempt(async () => {
        const [row] = await rows(
          selectionRow,
          `SELECT s.public_surface_id,s.app_id,s.stable_route,s.publisher_team_id,
            s.site_name,s.site_revision,${siteAudienceSql("s")} AS site_visibility,s.site_link_digest,
            v.release_id,v.number,v.title,${kindSql} AS kind,
            v.number=${newest("s.public_surface_id")} AS live
          FROM app_release_public_surfaces s
          JOIN app_release_site_versions v ON v.public_surface_id=s.public_surface_id
            AND v.number=coalesce(?,${newest("s.public_surface_id")})
          JOIN app_release_selection_ready e ON e.public_surface_id=s.public_surface_id AND e.release_id=v.release_id
          JOIN app_release_release_verification_metadata m ON m.release_id=v.release_id
          WHERE s.public_surface_id=? AND s.publisher_team_id=? AND s.site_name IS NOT NULL AND s.site_deleted=0 AND ${siteOpensForSql}`,
          input.number,
          input.siteId,
          input.teamId,
          input.asker,
        );
        if (row === undefined) return null;
        const { live, title, ...delivery } = row;
        return {
          ...delivery,
          title: title ?? row.site_name,
          live: live === 1,
        };
      });
    },
    /**
     * The version one publication made; null when its Release went live before
     * versions were kept. Going back to it later made another one.
     */
    made(
      siteId: string,
      releaseId: string,
    ): Effect.Effect<
      Readonly<{ number: number; title: string | null }> | null,
      SitePublicationError
    > {
      return attempt(async () => {
        const [row] = await rows(
          Schema.Struct({
            number: Schema.Number,
            title: Schema.NullOr(Schema.String),
          }),
          "SELECT number,title FROM app_release_site_versions WHERE public_surface_id=? AND release_id=? AND went_back_to IS NULL",
          siteId,
          releaseId,
        );
        return row ?? null;
      });
    },
    /** The commit of the newest version that has one; going back makes none. */
    lastCommit(
      siteId: string,
    ): Effect.Effect<string | null, SitePublicationError> {
      return attempt(async () => {
        const [row] = await rows(
          Schema.Struct({ source_revision: Schema.String }),
          `SELECT r.source_revision FROM app_release_site_versions v JOIN app_release_releases r ON r.release_id=v.release_id
          WHERE v.public_surface_id=? AND v.went_back_to IS NULL ORDER BY v.number DESC LIMIT 1`,
          siteId,
        );
        return row === undefined
          ? null
          : row.source_revision.slice("git:".length);
      });
    },
    /** Every version of one Site, newest first. */
    versions(
      teamId: string,
      siteId: string,
      asker: string | null,
    ): Effect.Effect<readonly SiteVersionRecord[], SitePublicationError> {
      return attempt(() =>
        rows(
          versionRow,
          `SELECT ${versionColumns} FROM ${versionTables}
          JOIN app_release_public_surfaces s ON s.public_surface_id=v.public_surface_id
          WHERE v.public_surface_id=? AND s.publisher_team_id=? AND s.site_deleted=0 AND ${siteOpensForSql} ORDER BY v.number DESC`,
          siteId,
          teamId,
          asker,
        ),
      );
    },
    /** First and newest version of each of the Team's Sites, and what is not live. */
    overview(teamId: string): Effect.Effect<
      Readonly<{
        versions: readonly SiteVersionRecord[];
        updates: readonly SiteUpdateRecord[];
      }>,
      SitePublicationError
    > {
      const sites =
        "SELECT public_surface_id FROM app_release_public_surfaces WHERE publisher_team_id=? AND site_name IS NOT NULL AND site_deleted=0";
      return attempt(async () => {
        const [versions, updates] = await Promise.all([
          rows(
            versionRow,
            `SELECT ${versionColumns} FROM ${versionTables} WHERE v.public_surface_id IN (${sites})
            AND (v.number=1 OR v.number=${newest("v.public_surface_id")}) ORDER BY v.number`,
            teamId,
          ),
          rows(
            updateRow,
            `SELECT public_surface_id,actor_kind,actor_id,started_at,failure FROM app_release_site_updates WHERE public_surface_id IN (${sites})`,
            teamId,
          ),
        ]);
        return { versions, updates };
      });
    },
    /** A publication started; the live version stays until it is done. */
    updating(input: {
      siteId: string;
      requestId: string;
      actor: SiteVersionDetails["actor"];
      at: number;
    }): Effect.Effect<void, SitePublicationError> {
      return attempt(async () => {
        await database
          .prepare(
            `INSERT INTO app_release_site_updates(public_surface_id,request_id,actor_kind,actor_id,started_at) VALUES(?,?,?,?,?)
            ON CONFLICT(public_surface_id) DO UPDATE SET request_id=excluded.request_id,actor_kind=excluded.actor_kind,actor_id=excluded.actor_id,started_at=excluded.started_at,failure=NULL`,
          )
          .bind(
            input.siteId,
            input.requestId,
            input.actor.kind,
            input.actor.id,
            input.at,
          )
          .run();
      });
    },
    /** It stopped, and why. A newer attempt's record is left alone. */
    updateFailed(input: {
      siteId: string;
      requestId: string;
      reason: string;
    }): Effect.Effect<void, SitePublicationError> {
      return attempt(async () => {
        await database
          .prepare(
            "UPDATE app_release_site_updates SET failure=? WHERE public_surface_id=? AND request_id=?",
          )
          .bind(input.reason, input.siteId, input.requestId)
          .run();
      });
    },
  };
}
