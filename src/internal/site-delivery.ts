import * as Schema from "effect/Schema";
import {
  appIdSchema,
  publicSurfaceIdSchema,
  releaseIdSchema,
  sha256DigestSchema,
  stableRouteSchema,
} from "./app-release-schema.js";
import type {
  PublicSurface,
  ReleaseId,
  Sha256Digest,
} from "./app-release-contract.js";

/** Who may open a Site; `member` is one person of its Team alone. */
export const siteAudienceSchema = Schema.Literals([
  "public",
  "unlisted",
  "private",
  "member",
]);
/** Who may open a Site, as the store reads it back. */
export type SiteAudience = Schema.Schema.Type<typeof siteAudienceSchema>;

/**
 * The stored visibility of one person's Site is `private`, and `site_member`
 * names that person. Every read takes the audience from here, so code that
 * knows only the Team's Sites never takes one for them.
 */
export const siteAudienceSql = (site: string) =>
  `CASE WHEN ${site}.site_member IS NULL THEN ${site}.site_visibility ELSE 'member' END`;

/**
 * The one check of whose Site it is, for every way to one: `s` is the Site and
 * the value is who asks, null for nobody known. It is no membership check.
 */
export const siteOpensForSql = "(s.site_member IS NULL OR s.site_member IS ?)";

/** The row every read of what a Site serves selects. */
export const siteDeliverySchema = Schema.Struct({
  public_surface_id: publicSurfaceIdSchema,
  app_id: appIdSchema,
  stable_route: stableRouteSchema,
  publisher_team_id: Schema.String,
  site_name: Schema.String,
  site_revision: Schema.Number,
  site_visibility: siteAudienceSchema,
  release_id: releaseIdSchema,
  site_link_digest: Schema.NullOr(sha256DigestSchema),
});
/** One current, eligible Site selection, read in one native snapshot. */
export type SiteDelivery = Readonly<{
  public_surface_id: PublicSurface["publicSurfaceId"];
  app_id: PublicSurface["appId"];
  stable_route: PublicSurface["stableRoute"];
  publisher_team_id: string;
  site_name: string;
  site_revision: number;
  site_visibility: SiteAudience;
  release_id: ReleaseId;
  site_link_digest: Sha256Digest | null;
}>;
