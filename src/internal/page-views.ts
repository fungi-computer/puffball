import { createHash } from "node:crypto";
import * as Schema from "effect/Schema";
import type { AppReleaseD1Database } from "../cloudflare.js";
import { viewLabel, viewToken } from "../site-host.js";

/** How long a view stays open after the desktop last asked for it. */
const pageViewLifetimeMs = 5 * 60 * 1_000;

export const pageViewsSchemaSql = `CREATE TABLE app_release_page_views (label_digest TEXT PRIMARY KEY CHECK(length(label_digest)=64), token_digest TEXT NOT NULL CHECK(length(token_digest)=64), team_id TEXT NOT NULL, member_id TEXT NOT NULL, session_id TEXT NOT NULL, browser_origin TEXT NOT NULL, app_json TEXT NOT NULL CHECK(json_valid(app_json)), public_surface_id TEXT NOT NULL REFERENCES app_release_public_surfaces(public_surface_id), version INTEGER CHECK(version>0), expires_at INTEGER NOT NULL) STRICT;
CREATE INDEX app_release_page_views_expiry ON app_release_page_views(expires_at);
CREATE INDEX app_release_page_views_surface ON app_release_page_views(public_surface_id);`;

/** The App window that shows the page, as it was admitted. */
const pageViewAppSchema = Schema.Struct({
  address: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("default"),
      appId: Schema.NonEmptyString,
    }),
    Schema.Struct({
      kind: Schema.Literal("installation"),
      installationId: Schema.NonEmptyString,
    }),
  ]),
  authorityVersion: Schema.Number,
  releaseId: Schema.NonEmptyString,
  surfaceRoute: Schema.NullOr(Schema.String),
});

/** Who opened a view, from which sign-in and in which App window. */
export type PageViewer = Readonly<{
  teamId: string;
  memberId: string;
  sessionId: string;
  /** The Team address the desktop runs on; only it may frame the page. */
  browserOrigin: string;
  app: Readonly<{
    address:
      | Readonly<{ kind: "default"; appId: string }>
      | Readonly<{ kind: "installation"; installationId: string }>;
    authorityVersion: number;
    releaseId: string;
    surfaceRoute: string | null;
  }>;
}>;
/** One open view: who looks at which version of which page, and until when. */
export type PageView = PageViewer &
  Readonly<{
    siteId: string;
    /** Null for a page from before versions: it is shown as it is now. */
    version: number | null;
    expiresAt: number;
  }>;

const rowSchema = Schema.Struct({
  token_digest: Schema.String,
  team_id: Schema.String,
  member_id: Schema.String,
  session_id: Schema.String,
  browser_origin: Schema.String,
  app_json: Schema.fromJsonString(pageViewAppSchema),
  public_surface_id: Schema.String,
  version: Schema.NullOr(Schema.Number),
  expires_at: Schema.Number,
});

const digest = (secret: string) =>
  createHash("sha256").update(secret).digest("hex");

/** One window's own view: another member, sign-in or App never matches. */
const mine =
  "label_digest=? AND team_id=? AND member_id=? AND session_id=? AND browser_origin=? AND json_extract(app_json,'$.address')=json(?) AND public_surface_id=? AND expires_at>?";
const owner = (
  label: string,
  viewer: PageViewer,
  siteId: string,
  now: number,
) =>
  [
    digest(label),
    viewer.teamId,
    viewer.memberId,
    viewer.sessionId,
    viewer.browserOrigin,
    JSON.stringify(viewer.app.address),
    siteId,
    now,
  ] as const;

/**
 * Short-lived addresses for looking at one version of one page. An address
 * holds two secrets: the label, which the network can see, and a token, which
 * it cannot. Neither is kept, only their digests. A view is no permission by
 * itself: whoever serves it asks for the member's rights again each time.
 */
export function createD1PageViews(database: AppReleaseD1Database) {
  const expired = (now: number) =>
    database
      .prepare("DELETE FROM app_release_page_views WHERE expires_at<=?")
      .bind(now);
  return {
    /** Forget every view that is over. */
    async prune(now: number): Promise<void> {
      await expired(now).run();
    },
    /** Open one version of a page for one App window, at an address of its own. */
    async open(
      viewer: PageViewer,
      page: Readonly<{ siteId: string; version: number | null }>,
      now: number,
    ) {
      const label = viewLabel();
      const token = viewToken();
      const expiresAt = now + pageViewLifetimeMs;
      await database.batch([
        expired(now),
        database
          .prepare(
            `INSERT INTO app_release_page_views(label_digest,token_digest,team_id,member_id,session_id,browser_origin,app_json,public_surface_id,version,expires_at)
             VALUES(?,?,?,?,?,?,?,?,?,?)`,
          )
          .bind(
            digest(label),
            digest(token),
            viewer.teamId,
            viewer.memberId,
            viewer.sessionId,
            viewer.browserOrigin,
            JSON.stringify(viewer.app),
            page.siteId,
            page.version,
            expiresAt,
          ),
      ]);
      return { label, token, expiresAt };
    },
    /** An open view, and whether the caller also knows its token. */
    async read(label: string, token: string | null, now: number) {
      const found = await database
        .prepare(
          `SELECT token_digest,team_id,member_id,session_id,browser_origin,app_json,public_surface_id,version,expires_at
           FROM app_release_page_views WHERE label_digest=? AND expires_at>?`,
        )
        .bind(digest(label), now)
        .first();
      if (found === null) return null;
      const row = Schema.decodeUnknownSync(rowSchema)(found);
      const view: PageView = {
        teamId: row.team_id,
        memberId: row.member_id,
        sessionId: row.session_id,
        browserOrigin: row.browser_origin,
        app: row.app_json,
        siteId: row.public_surface_id,
        version: row.version,
        expiresAt: row.expires_at,
      };
      // Both sides are digests, so the time this takes says nothing.
      return {
        view,
        knowsToken: token !== null && digest(token) === row.token_digest,
      };
    },
    /**
     * Keep an open view open, under the same address. Null when it is not this
     * window's own open view.
     */
    async renew(
      label: string,
      viewer: PageViewer,
      siteId: string,
      now: number,
    ): Promise<Readonly<{ version: number | null; expiresAt: number }> | null> {
      const row = await database
        .prepare(
          `UPDATE app_release_page_views SET expires_at=?,app_json=? WHERE ${mine} RETURNING version,expires_at`,
        )
        .bind(
          now + pageViewLifetimeMs,
          JSON.stringify(viewer.app),
          ...owner(label, viewer, siteId, now),
        )
        .first();
      if (row === null) return null;
      const renewed = Schema.decodeUnknownSync(
        Schema.Struct({
          version: Schema.NullOr(Schema.Number),
          expires_at: Schema.Number,
        }),
      )(row);
      return { version: renewed.version, expiresAt: renewed.expires_at };
    },
    /** End this window's own view; any other one stays. */
    async close(
      label: string,
      viewer: PageViewer,
      siteId: string,
      now: number,
    ): Promise<void> {
      await database
        .prepare(`DELETE FROM app_release_page_views WHERE ${mine}`)
        .bind(...owner(label, viewer, siteId, now))
        .run();
    },
  };
}
