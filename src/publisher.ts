import * as Schema from "effect/Schema";
export * from "./site-publication.js";

import type { AppId, SourceRevision } from "./internal/app-release-contract.js";
import {
  appIdSchema,
  sourceRevisionSchema,
  releaseIdSchema,
} from "./internal/app-release-schema.js";

const boundedIdentity = Schema.String.pipe(
  Schema.check(Schema.isMinLength(1)),
  Schema.check(Schema.isMaxLength(256)),
);

/**
 * Canonical source repository resolved by the product publisher. An
 * `installation` source is one project an installation keeps for its Team: the
 * host owns the repository, and the App's recipe is in each of its commits.
 */
export const appSourceRepositorySchema = Schema.Struct({
  provider: Schema.Literals(["artifacts", "github", "installation"]),
  repository: Schema.String.pipe(
    Schema.check(Schema.isMinLength(1)),
    Schema.check(Schema.isMaxLength(1024)),
  ),
  branch: Schema.Literal("main"),
});

/** Every kind of source one App may be registered with. */
export const teamAppPublisherProviderSchema = Schema.Literals([
  ...appSourceRepositorySchema.fields.provider.literals,
  "captured-output",
]);

/** Captured Site output carries Release provenance rather than a fictitious repository. */
export const appPublicationSourceSchema = Schema.Union([
  appSourceRepositorySchema,
  Schema.Struct({ provider: Schema.Literal("captured-output") }),
]);

/** Publisher-owned permission to copy source, independent of App permissions. */
export const appSourceSharingSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("private") }),
  Schema.Struct({
    kind: Schema.Literal("forkable"),
    license: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4096),
    ),
  }),
]);

/** Publisher permission and retained license for copying App source. */
export type AppSourceSharing = Schema.Schema.Type<
  typeof appSourceSharingSchema
>;

/** Team-owned publication authority for one separately registered App. */
export const teamAppPublisherRegistrationSchema = Schema.Struct({
  appId: appIdSchema,
  teamId: boundedIdentity,
  source: appPublicationSourceSchema,
  sourceSharing: Schema.optionalKey(appSourceSharingSchema),
  forkedFrom: Schema.optionalKey(
    Schema.Struct({
      appId: appIdSchema,
      releaseId: releaseIdSchema,
      /** Upstream license retained as provenance, never permission to share this fork. */
      license: Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(4096),
      ),
    }),
  ),
  templateSeed: Schema.optionalKey(
    Schema.Struct({ appId: appIdSchema, revision: sourceRevisionSchema }),
  ),
});

/** Pinned builder origin, independent of source sharing and host trust. */
export type TeamAppTemplateSeed = Readonly<{
  appId: AppId;
  revision: SourceRevision;
}>;

/** Parsed immutable source location used to build one App. */
export type AppSourceRepository = Schema.Schema.Type<
  typeof appSourceRepositorySchema
>;
/** Parsed Team ownership record for one App publisher. */
export type TeamAppPublisherRegistration = Schema.Schema.Type<
  typeof teamAppPublisherRegistrationSchema
>;

/** Result of reading the durable publisher registered for an App. */
export type TeamAppPublisherRegistrationRead =
  | Readonly<{
      kind: "found";
      registration: TeamAppPublisherRegistration;
    }>
  | Readonly<{ kind: "absent" }>;

/** Idempotent result of registering one App publisher. */
export type TeamAppPublisherRegistrationCreate =
  | Readonly<{
      kind: "created" | "existing";
      registration: TeamAppPublisherRegistration;
    }>
  | Readonly<{ kind: "conflict" }>;

/** Team-scoped decision for publishing a registered App. */
export type TeamAppPublicationAuthorization =
  | Readonly<{
      kind: "authorized";
      registration: TeamAppPublisherRegistration;
    }>
  | Readonly<{ kind: "absent" | "denied" }>;

/** Durable App publisher facts; Team membership remains owned by Hub. */
export type TeamAppPublisherRegistry = Readonly<{
  /** Read the publisher registration for an App. */
  read(appId: AppId): Promise<TeamAppPublisherRegistrationRead>;
  /** Atomically create or observe one immutable publisher registration. */
  register(
    registration: TeamAppPublisherRegistration,
  ): Promise<TeamAppPublisherRegistrationCreate>;
  /** Publisher-controlled source policy; App/Team/source/fork provenance stay immutable. */
  setSourceSharing(
    appId: AppId,
    teamId: string,
    sharing: Schema.Schema.Type<typeof appSourceSharingSchema>,
  ): Promise<"updated" | "denied">;
  /** Authorize a Team against the App's retained publisher registration. */
  authorize(
    appId: AppId,
    teamId: string,
  ): Promise<TeamAppPublicationAuthorization>;
}>;

/** Policy refusals are safe to show on either host; provider diagnostics stay in the cause. */
export const appSourceForkRefusals = {
  publisher_missing: {
    status: 503,
    message: "App forking is not configured: the Publisher binding is missing.",
  },
  owner_required: {
    status: 403,
    message: "Only Team owners and admins can fork this App.",
  },
  not_a_member: { status: 403, message: "You are not a member of this Team." },
  maker_left: {
    status: 403,
    message:
      "The person who made this Agent has left the Team. A Team owner or admin can take the Agent over in Team settings.",
  },
  role_lacks_capability: {
    status: 403,
    message: "Your Team role cannot fork Apps.",
  },
  not_installed: {
    status: 403,
    message: "This App is not installed here, so it cannot be forked.",
  },
  invalid_request: {
    status: 400,
    message: "The App source fork request has invalid identities.",
  },
  fork_conflict: {
    status: 409,
    message:
      "The destination repository or its recorded source does not match this fork request. Start a new fork request with a different name.",
  },
  source_metadata_unavailable: {
    status: 503,
    message:
      "The App source registration could not be read or saved. Retry the same fork request.",
  },
  provider_unavailable: {
    status: 503,
    message:
      "The source repository provider is unavailable. Retry the same fork request.",
  },
  source_private: {
    status: 403,
    message:
      "The publisher keeps this App's source private, so it cannot be forked.",
  },
  source_not_shared: {
    status: 403,
    message:
      "The publisher has not shared this App's source with permission to fork it.",
  },
  source_unavailable: {
    status: 403,
    message:
      "The publisher has not supplied an editable source repository for this App.",
  },
  release_unavailable: {
    status: 409,
    message: "This App has no installed Release available to fork.",
  },
  source_changed: {
    status: 409,
    message:
      "The source repository has changed since this App's installed Release. Publish and select that revision, then start a new fork request with a different name.",
  },
  build_recipe_unavailable: {
    status: 503,
    message:
      "This App's verified build recipe is unavailable, so its source cannot be forked safely.",
  },
} as const;
/** A portable reason an installed App could not be forked. */
export type AppSourceForkRefusal = keyof typeof appSourceForkRefusals;
/** Stable destination receipt or plain refusal from either host. */
export type AppSourceForkResult =
  | Readonly<{ kind: "forked"; appId: string; repository: string }>
  | Readonly<{ kind: "refused"; code: AppSourceForkRefusal; message: string }>;

/** The native fork reply, shared with App SDK consumers on either host. */
export const appSourceForkResultSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("forked"),
    appId: appIdSchema,
    repository: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("refused"),
    code: Schema.Literals(
      Object.keys(appSourceForkRefusals).filter(isAppSourceForkRefusal),
    ),
    message: Schema.String,
  }),
]);
/** Recognize a refusal code at an App or host transport boundary. */
export function isAppSourceForkRefusal(
  code: string,
): code is AppSourceForkRefusal {
  return Object.hasOwn(appSourceForkRefusals, code);
}
