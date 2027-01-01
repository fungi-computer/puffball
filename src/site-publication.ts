import * as Schema from "effect/Schema";
import {
  publicSurfaceIdSchema,
  sha256DigestSchema,
} from "./internal/app-release-schema.js";
import {
  siteAudienceSchema,
  type SiteAudience,
} from "./internal/site-delivery.js";

export { siteAudienceSchema, type SiteAudience };

/**
 * Bounds of captured, already-built Computer output. A file crosses the Agent's
 * tool call whole (16 MiB there), and a Site is a Release, so the count and the
 * total are a Release's. The host's asset policy must admit at least as much.
 */
export const sitePublicationLimits = {
  files: 2_000,
  totalBytes: 100 * 1024 * 1024,
  fileBytes: 16 * 1024 * 1024,
} as const;

/** Longest title and "what changed" note of one version. */
export const siteTextLimits = { title: 120, changed: 500 } as const;

/**
 * What a Team without credit may serve from one Site in a UTC calendar day.
 * A Team with credit has no daily limit (owner decision, 2026-12-23).
 */
export const siteTrafficLimits = {
  dailyRequestsWithoutCredit: 100_000,
} as const;

/** The UTC calendar day a Site's traffic is counted against, as YYYY-MM-DD. */
export function siteTrafficDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Midnight UTC that ends `now`'s traffic day, in milliseconds. */
export function siteTrafficResetsAt(now: number): number {
  return Date.parse(siteTrafficDay(now)) + 24 * 60 * 60 * 1000;
}

/** Team-local Site name, separate from its opaque route and identity. */
export const siteNameSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9._-]{1,128}$/u),
);
/** What an Agent may choose for a Site; `member` is only that person's to choose. */
export const siteVisibilitySchema = Schema.Literals([
  "public",
  "unlisted",
  "private",
]);

const openness = { member: 0, private: 1, unlisted: 2, public: 3 } as const;
/** Plain words for a change that lets more people open a Site; otherwise undefined. */
export function siteOpenedNotice(
  from: SiteAudience,
  to: SiteAudience,
): string | undefined {
  if (openness[to] <= openness[from]) return undefined;
  const before = {
    member: "Only one member of the Team",
    private: "Only the Team",
    unlisted: "Only people with the share link",
    public: "Everyone",
  }[from];
  const now = {
    member: "that member",
    private: "the whole Team",
    unlisted: "anyone with its share link",
    public: "anyone with its URL",
  }[to];
  return `${before} could open this Site before. Now ${now} can.`;
}

/** Artifact-local names are relative POSIX paths, never filesystem paths or URLs. */
export const siteFilePathSchema = Schema.String.check(
  Schema.makeFilter(
    (path) =>
      path.length > 0 &&
      !path.startsWith("/") &&
      !path.includes("\\") &&
      !/\p{Cc}/u.test(path) &&
      path
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== ".."),
  ),
);
const staticExtensions = new Set([
  "html",
  "css",
  "js",
  "mjs",
  "json",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "ico",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "mp4",
  "webm",
  "mp3",
  "ogg",
  "wav",
  "pdf",
  "csv",
  "wasm",
  "txt",
  "xml",
  "webmanifest",
  "map",
]);
/** Static media vocabulary; executable server sources never enter a folder bundle. */
export function isStaticSitePath(path: string): boolean {
  return staticExtensions.has(path.split(".").at(-1)?.toLowerCase() ?? "");
}
const object = {
  digest: sha256DigestSchema,
  byteLength: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(sitePublicationLimits.fileBytes),
  ),
};
/** Closed captured output with file-count, byte and static-media bounds. */
export const siteBundleSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("static"),
    files: Schema.Array(
      Schema.Struct({
        path: siteFilePathSchema.check(Schema.makeFilter(isStaticSitePath)),
        ...object,
      }),
    ).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(sitePublicationLimits.files),
      Schema.makeFilter(
        (files) =>
          files.some((file) => file.path === "index.html") &&
          new Set(files.map((file) => file.path)).size === files.length &&
          files.reduce((sum, file) => sum + file.byteLength, 0) <=
            sitePublicationLimits.totalBytes,
      ),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("worker"),
    entry: Schema.Struct(object),
  }),
]);
/** Captured output references inside the admitted Team content namespace. */
export type SiteBundle = Schema.Schema.Type<typeof siteBundleSchema>;

/** Domain request after the Agent has uploaded content-addressed objects. */
export const sitePublicationRequestSchema = Schema.Struct({
  requestId: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(128),
  ),
  name: siteNameSchema,
  intentDigest: sha256DigestSchema,
  /** Left out, the Site stays as open as it is; a new one opens only for its Team. */
  visibility: Schema.optionalKey(siteVisibilitySchema),
  /** What people see as this version's name. */
  title: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(siteTextLimits.title),
  ),
  /** What is different in this version, in the maker's words. */
  changed: Schema.NullOr(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(siteTextLimits.changed),
    ),
  ),
  bundle: siteBundleSchema,
  /** The captured source itself is inside `node_modules`: bundle paths cannot say. */
  fromNodeModules: Schema.optionalKey(Schema.Literal(true)),
});
/** Parsed publication request, without host principal or quota fields. */
export type SitePublicationRequest = Schema.Schema.Type<
  typeof sitePublicationRequestSchema
>;
/** Retry lookup and capacity admission identify the Site without waking its Computer. */
export const sitePublicationReceiptRequestSchema = Schema.Struct({
  name: siteNameSchema,
  requestId: sitePublicationRequestSchema.fields.requestId,
  intentDigest: sha256DigestSchema,
  fromNodeModules: sitePublicationRequestSchema.fields.fromNodeModules,
});
/** Site name, publication request key and captured tool-intent digest. */
export type SitePublicationReceiptRequest = Schema.Schema.Type<
  typeof sitePublicationReceiptRequestSchema
>;

/** `node_modules` is not synced from a running Computer, so its saved files go unchecked. */
export const uncheckedFilesNotice =
  "node_modules changes are not synced from the running Computer, so files copied from there were not checked.";

/** Whether a path, or anything above it, is a `node_modules` folder. */
export const inNodeModules = (path: string): boolean =>
  path.split("/").includes("node_modules");

/** Whether a captured publication carries files that went unchecked. */
export const carriesUncheckedFiles = (
  request: Pick<SitePublicationRequest, "bundle" | "fromNodeModules">,
): boolean =>
  request.fromNodeModules === true ||
  (request.bundle.kind === "static" &&
    request.bundle.files.some((file) => inNodeModules(file.path)));

/** Keep any notice the result already has, and say this one after it. */
export const withUncheckedFilesNotice = <Result extends SitePublicationResult>(
  result: Result,
): Result =>
  result.kind !== "published"
    ? result
    : {
        ...result,
        notice:
          result.notice === undefined
            ? uncheckedFilesNotice
            : `${result.notice} ${uncheckedFilesNotice}`,
      };

/** Closed rejection vocabulary for publication and retry lookup. */
export const sitePublicationCodes = [
  "denied",
  "invalid",
  "too_large",
  "conflict",
  "limit",
  "unavailable",
] as const;
/** One publication rejection code. */
export type SitePublicationCode = (typeof sitePublicationCodes)[number];
/**
 * Which check refused, when the coarse code does not say. Closed and free of
 * ids. `agent_not_granted` is the same reason Agent App actions use: the Team
 * owner has not given this Agent the Team Git "Publish Apps" permission.
 * `site_name_closed`: a deleted Site had this name, and a deleted name never
 * reopens; the caller picks another.
 * `public_site_limit`: the Site may exist, but not open to everyone.
 * `site_allowance_changed`: retry publication with a fresh allowance, not a pack.
 */
export const sitePublicationReasons = [
  "agent_not_granted",
  "site_link_keyring_missing",
  "site_name_closed",
  "public_site_limit",
  "site_allowance_changed",
] as const;
/** One closed refusal reason. */
export type SitePublicationReason = (typeof sitePublicationReasons)[number];
/** Typed internal failure closed to a plain RPC rejection at the host boundary. */
export class SitePublicationError extends Schema.TaggedError<SitePublicationError>()(
  "SitePublicationError",
  {
    code: Schema.Literals(sitePublicationCodes),
    reason: Schema.optional(Schema.Literals(sitePublicationReasons)),
    /** The caller's own file that was refused, and why, in plain words. */
    detail: Schema.optional(Schema.String),
    /**
     * Set only where it is known that this attempt put nothing live and changed
     * nobody's access. Without it an `unavailable` outcome is unknown.
     */
    unchanged: Schema.optional(Schema.Literal(true)),
  },
) {}
/** Published immutable Release receipt or a closed rejection. */
export type SitePublicationResult =
  | Readonly<{
      kind: "published";
      siteId: string;
      /** The version this publication made; null for one from before versions. */
      version: number | null;
      title: string;
      url: string;
      visibility: SiteAudience;
      releaseId: string;
      /** What the person should be told along with the link. */
      notice?: string;
    }>
  | Readonly<{
      kind: "rejected";
      code: SitePublicationCode;
      reason?: SitePublicationReason;
      detail?: string;
      /** This attempt is known to have put nothing live. */
      unchanged?: true;
    }>;

/** Host-only additions: no tool input may choose Team, actor or quota. */
export type AdmittedSitePublication = SitePublicationRequest &
  Readonly<{
    teamId: string;
    actorId: string;
    /** The member whose conversation this comes from; null when nobody is known. */
    asker: string | null;
    teamOrigin?: string | undefined;
    /** How many Sites the Team can have; null when no number holds. */
    siteLimit: number | null;
    /** Billing's atomic allowance revision. Absence/null never bypasses a native fence. */
    capacityRevision?: number | null;
    /** The conversation the Agent published from, when there is one. */
    conversation: Readonly<{ agentId: string; sessionId: string }> | null;
    /** How many of them may be public; null when no number holds. */
    publicSiteLimit: number | null;
  }>;

/** Site reads remain scoped to the Team selected by the trusted door. */
export const siteReadRequestSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("list") }),
  Schema.Struct({ kind: Schema.Literal("get"), siteId: publicSurfaceIdSchema }),
]);
/** Team-scoped list or current Site lookup input. */
export type SiteReadRequest = Schema.Codec.Encoded<
  typeof siteReadRequestSchema
>;
const siteMutation = {
  requestId: sitePublicationRequestSchema.fields.requestId,
  siteId: publicSurfaceIdSchema,
};
/** A request id names one lifecycle intent; repeating unlisted with a new id rotates. */
export const siteMutationRequestSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("visibility"),
    ...siteMutation,
    /**
     * The visibility the actor saw when they chose. Refused as a conflict once
     * it is stale, so nobody opens a Site its Team has closed meanwhile.
     */
    from: siteAudienceSchema,
    visibility: siteAudienceSchema,
  }),
  Schema.Struct({ kind: Schema.Literal("rotate"), ...siteMutation }),
  Schema.Struct({ kind: Schema.Literal("delete"), ...siteMutation }),
]);
/** One visibility, link rotation or deletion intent with its stable request key. */
export type SiteMutationRequest = Schema.Codec.Encoded<
  typeof siteMutationRequestSchema
>;
/** Member/Agent-facing projection; no storage keys, ciphertext or host credentials. */
export type SiteInfo = Readonly<{
  siteId: string;
  name: string;
  url: string;
  releaseId: string | null;
  /** Today's (UTC) request count. Only a Team without credit has a daily limit; past it the Site refuses visitors until `resetsAt`. */
  traffic: Readonly<{
    day: string;
    requests: number;
    dailyLimitWithoutCredit: number;
    resetsAt: string;
  }>;
}> &
  (
    | Readonly<{ visibility: "public" }>
    | Readonly<{ visibility: "private" }>
    | Readonly<{ visibility: "member" }>
    | Readonly<{ visibility: "unlisted"; shareUrl: string }>
  );
/** Current admitted Site projections or one closed rejection. */
export type SiteReadResult =
  | Readonly<{
      kind: "listed";
      sites: readonly SiteInfo[];
      /**
       * Names held with nothing live: not published, no address and nobody can
       * open them. Each still counts against the Team's Sites, and can be
       * published under again or deleted.
       */
      unpublished?: readonly Readonly<{ siteId: string; name: string }>[];
      /** What this list never holds, whether or not there is any. */
      notice?: string;
    }>
  | Readonly<{ kind: "found"; site: SiteInfo }>
  | Extract<SitePublicationResult, { kind: "rejected" }>;
/** Current Site projection or deletion receipt after an admitted lifecycle intent. */
export type SiteMutationResult =
  | Readonly<{ kind: "updated"; site: SiteInfo }>
  | Readonly<{ kind: "deleted"; siteId: string }>
  | Extract<SitePublicationResult, { kind: "rejected" }>;
