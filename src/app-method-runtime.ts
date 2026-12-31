import { teamRoleSchema } from "@fungi.computer/cairn/team-role";
export { backgroundSyncAllowed } from "./internal/background-sync.js";
import * as z from "zod/mini";
import { memberLane } from "./internal/member-lane.js";

/** Reserved JavaScript, RPC and lifecycle names are never App method names. */
export const appApiReservedMethodNames = Object.freeze({
  intrinsic: [
    "constructor",
    "toString",
    "valueOf",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
  ],
  rpc: ["then", "dup", "connect", "id", "name"],
  instance: ["ctx", "env"],
  lifecycle: [
    "gill",
    "onGitPush",
    "syncRefused",
    "authorizeGitPush",
    "authorizeGitRepository",
    "onRegion",
    "fetch",
    "alarm",
    "queue",
    "scheduled",
    "tail",
    "trace",
    "email",
    "test",
    "tailStream",
    "webSocketMessage",
    "webSocketClose",
    "webSocketError",
  ],
} as const);
/** Sole caller grammar shared by the lightweight runtime and Effect adapter. */
const identity = z.string().check(z.minLength(1), z.maxLength(256));
/** The admitting host's scope, never selected by App input or browser headers. */
export const appCallerScopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("team"), teamId: identity }),
  z.strictObject({ kind: z.literal("standalone"), tenant: identity }),
]);
/** One host-derived scope shared by caller attribution and Instance admission. */
export type AppCallerScope = z.output<typeof appCallerScopeSchema>;
const memberActor = z.object({ kind: z.literal("member"), memberId: identity });
const agentActor = z.object({ kind: z.literal("agent"), agentId: identity });
const keyActor = z.object({ kind: z.literal("team-key"), keyId: identity });
/** Actor identity attested by the host, shared by calls and Workflow arming. */
export const hostActorSchema = z.discriminatedUnion("kind", [
  memberActor,
  agentActor,
  keyActor,
]);
/** The host's verified member, Agent or Team-key identity. */
export type HostActor = z.output<typeof hostActorSchema>;
/** Host-held Workflow attribution, delivered separately from guest input. */
export const workflowAttestationSchema = z.object({
  /** Published Workflow selected by the run owner. */
  workflowId: identity,
  /** Run identity held by the run owner. */
  runId: identity,
  /** Node selected by the stored published Workflow. */
  nodeId: identity,
  /** Actor that armed the run, re-admitted by the host at dispatch. */
  armedBy: hostActorSchema,
});
/** Workflow attribution shared by invocation frames and Git writers. */
export type WorkflowAttestation = z.output<typeof workflowAttestationSchema>;
// Keep the single origin grammar in the lightweight caller module. The host-side
// background-replay entry exposes this same schema without a runtime import cycle.
const backgroundOrigin = z.lazy(() =>
  z.strictObject({
    method: z.string().check(z.refine((name) => isAppApiMethodName(name))),
    seal: z.string().check(z.regex(/^[A-Za-z0-9_-]{43}$/u)),
  }),
);
/** Sole grammar for the host-minted Computer pin and actor attribution. */
export const appMethodCallerSchema = z.object({
  scope: appCallerScopeSchema,
  computerId: z.nullable(identity),
  /** Host-attested repository ceiling; absent preserves unscoped key access. */
  repositoryScope: z.optional(
    z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("all") }),
      z.strictObject({ kind: z.literal("selected"), ids: z.array(identity) }),
    ]),
  ),
  /** Installation selected by the host for repository-scoped attribution. */
  repositoryInstallationId: z.optional(identity),
  actor: hostActorSchema,
  /** The host identified this as a member's own App-page call, not another App, Workflow or job. */
  memberWindow: z.optional(z.literal(true)),
  /** Host-attested enqueue eligibility for this ordinary write; absent otherwise. */
  backgroundLane: z.optional(
    z.string().check(z.minLength(8), z.maxLength(263)),
  ),
  /** Host-sealed foreground method for durable jobs; paired with backgroundLane. */
  backgroundOrigin: z.optional(backgroundOrigin),
  /** Team role attested by the host, never selected by App method input. */
  role: z.optional(teamRoleSchema),
  /**
   * The host attests that this member is currently the Team's only member.
   * Present only on a member's own call; never on an Agent, Team key or
   * Workflow node, and never selected by App method input.
   */
  soleMember: z.optional(z.literal(true)),
  /** Present only on a Workflow node invocation admitted by its host. */
  workflow: z.optional(workflowAttestationSchema),
  /**
   * The host's stable key for this logical call (for example one Workflow
   * node), the same on every retry. A method with side effects uses it to do
   * its work at most once. Absent when the caller supplies its own request id.
   */
  idempotencyKey: z.optional(
    z.string().check(z.minLength(1), z.maxLength(128)),
  ),
});
const strictActor = z.discriminatedUnion("kind", [
  z.strictObject(memberActor.shape),
  z.strictObject(agentActor.shape),
  z.strictObject(keyActor.shape),
]);
const strictCaller = z.strictObject({
  ...appMethodCallerSchema.shape,
  actor: strictActor,
  workflow: z.optional(
    z.strictObject({
      ...workflowAttestationSchema.shape,
      armedBy: strictActor,
    }),
  ),
});
/** Trusted attribution delivered separately from App method arguments. */
export type AppMethodCallContext = z.output<typeof appMethodCallerSchema>;
/** Decode trusted host attribution through the sole runtime-neutral grammar. */
export const parseAppMethodCallContext = (
  value: unknown,
  rejectUnknownKeys = false,
): AppMethodCallContext =>
  validateCaller(
    (rejectUnknownKeys ? strictCaller : appMethodCallerSchema).parse(value),
  );

/** The host's repository ceiling, projected to the called installation. */
export type KeyRepositoryScope = Readonly<{
  /** The scoped Team key. */
  keyId: string;
  /** Repository names in this installation the key may reach. */
  repositories: readonly string[] | "all";
}>;

/**
 * The scope an App must enforce for this caller, or `undefined` when the caller
 * is not a scoped key. A missing installation pin grants no repository, never a
 * global fallback.
 */
export function callerRepositoryScope(
  caller: AppMethodCallContext,
): KeyRepositoryScope | undefined {
  if (caller.actor.kind !== "team-key" || caller.repositoryScope === undefined)
    return undefined;
  const keyId = caller.actor.keyId;
  const installation = caller.repositoryInstallationId;
  if (installation === undefined) return { keyId, repositories: [] };
  if (caller.repositoryScope.kind === "all")
    return { keyId, repositories: "all" };
  const prefix = `${installation}/`;
  return {
    keyId,
    repositories: caller.repositoryScope.ids
      .filter((id) => id.startsWith(prefix))
      .map((id) => id.slice(prefix.length)),
  };
}

function validateCaller(context: AppMethodCallContext): AppMethodCallContext {
  if (
    (context.repositoryScope !== undefined ||
      context.repositoryInstallationId !== undefined) &&
    context.actor.kind !== "team-key"
  )
    throw new Error("Only a Team key carries a repository scope");
  if (
    context.soleMember !== undefined &&
    (context.actor.kind !== "member" || context.workflow !== undefined)
  )
    throw new Error("Only a member's own call can be its Team's sole member");
  if (
    (context.backgroundLane === undefined) !==
    (context.backgroundOrigin === undefined)
  )
    throw new Error("Background lane and origin must be attested together");
  if (
    context.backgroundLane !== undefined &&
    (context.actor.kind !== "member" ||
      context.workflow !== undefined ||
      context.backgroundLane !== memberLane(context.actor.memberId))
  )
    throw new Error("Background lane must name an ordinary member");
  return context;
}

/** Shared domain grammar for generated RPC method names. */
export const isAppApiMethodName = (name: string): boolean =>
  name.length <= 80 &&
  /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/.test(name) &&
  !Object.values(appApiReservedMethodNames)
    .flat()
    .some((reserved) => reserved === name);

/** One text frame a Region connection may carry in either direction. */
export const maxAppRegionMessageBytes = 65_536;
/** Every frame one Region reply sends, together: 16 full frames, not 256. */
export const maxAppRegionReplyBytes = 1_048_576;
const utf8Bytes = (data: string) => new TextEncoder().encode(data).byteLength;
const regionConnection = z.string().check(z.minLength(1), z.maxLength(64));
const regionData = z
  .string()
  .check(z.refine((data) => utf8Bytes(data) <= maxAppRegionMessageBytes));

/**
 * The bounded events a `region` supervisor delivers to App code. Only a
 * connect carries a caller, and the host stamps it at admission; messages,
 * closes and alarms confer no caller authority.
 */
export const appRegionEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("connect"),
    connection: regionConnection,
    caller: appMethodCallerSchema,
  }),
  z.strictObject({
    kind: z.literal("message"),
    connection: regionConnection,
    data: regionData,
  }),
  z.strictObject({ kind: z.literal("close"), connection: regionConnection }),
  z.strictObject({ kind: z.literal("alarm") }),
]);
/** One decoded supervisor event for a region backend. */
export type AppRegionEvent = z.output<typeof appRegionEventSchema>;

/** What App code may ask its supervisor to do after one event. */
export const appRegionReplySchema = z.strictObject({
  send: z.optional(
    z
      .array(z.strictObject({ connection: regionConnection, data: regionData }))
      .check(
        z.maxLength(256),
        z.refine(
          (sends) =>
            sends.reduce((total, { data }) => total + utf8Bytes(data), 0) <=
            maxAppRegionReplyBytes,
        ),
      ),
  ),
  close: z.optional(z.array(regionConnection).check(z.maxLength(256))),
  /** The App's next wake; null clears it, absent keeps it. */
  wakeAt: z.optional(
    z.nullable(
      z.number().check(z.int(), z.positive(), z.lte(Number.MAX_SAFE_INTEGER)),
    ),
  ),
});
/** One decoded, bounded region backend reply. */
export type AppRegionReply = z.output<typeof appRegionReplySchema>;
