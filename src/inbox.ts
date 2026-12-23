import * as Schema from "effect/Schema";

const identity = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(256),
);
const time = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
);

/** One Session, projected by its Agent owner, with this member's visit. */
export const memberInboxSessionSchema = Schema.Union([
  Schema.Struct({
    agentId: identity,
    sessionId: identity,
    title: Schema.String.check(Schema.isMaxLength(4_096)),
    triggerId: Schema.optionalKey(identity),
    createdAt: time,
    lastActivityAt: time,
    settledAt: Schema.optionalKey(time),
    visitedAt: Schema.optionalKey(time),
    state: Schema.Literals(["needs_you", "running", "errored", "done"]),
  }),
  Schema.Struct({
    agentId: identity,
    sessionId: identity,
    state: Schema.Literal("unavailable"),
  }),
]);
/** Parsed Session facts in the shared Inbox vocabulary. */
export type MemberInboxSession = typeof memberInboxSessionSchema.Type;

/** A review's engine identity, independent of its native delivery coordinates. */
export const workflowReviewKeySchema = Schema.Struct({
  runId: identity,
  nodeId: identity,
  iteration: identity,
});
/** The run, node and iteration that identify one human review. */
export type WorkflowReviewKey = typeof workflowReviewKeySchema.Type;

/** Facts delivered to an admitted reviewer by the run owner, never a fake Session. */
export const workflowReviewInboxItemSchema = Schema.Struct({
  kind: Schema.Literal("workflow-review"),
  key: workflowReviewKeySchema,
  installationId: identity,
  /** Raw unpublished graphs have no immutable publication identity. */
  workflowId: Schema.NullOr(identity),
  workflowTitle: Schema.String,
  reviewTitle: Schema.String,
  reviewers: Schema.Literals(["runner", "owners"]),
  show: Schema.Array(Schema.Json),
  choices: Schema.optionalKey(Schema.Array(identity)),
  /** Actual insertion time and the stored deadline, retained on replay. */
  openedAt: time,
  expiresAt: time,
  state: Schema.Literals([
    "pending",
    "answered",
    "delivered",
    "timed_out",
    "closed",
  ]),
});
/** A reviewer-visible projection of a saved Workflow review. */
export type WorkflowReviewInboxItem = typeof workflowReviewInboxItemSchema.Type;

/**
 * The INBOX wire has one vocabulary on every host and App client. An older
 * client only counts the rows of a kind it does not know. So a new kind names
 * its row by `agentId`, `sessionId`, `installationId` or `key`, and its removal
 * has the same names with `deleted: true`.
 */
export const memberInboxItemSchema = Schema.Union([
  memberInboxSessionSchema,
  workflowReviewInboxItemSchema,
]);
/** An Inbox row is a Session or a human Workflow review. */
export type MemberInboxItem = typeof memberInboxItemSchema.Type;
/**
 * An Agent's identity (name or avatar) changed. It carries no new identity: a
 * client re-reads its Agent directory. It is a change signal on the feed, never
 * a row in a page.
 */
export const agentIdentityInboxItemSchema = Schema.Struct({
  kind: Schema.Literal("agent-identity"),
  agentId: identity,
});
/** The signal that an Agent's name or avatar changed. */
export type AgentIdentityInboxItem = typeof agentIdentityInboxItemSchema.Type;
/** A row replacement, an Agent-owned Session deletion or an Agent identity change. */
export const memberInboxDeltaItemSchema = Schema.Union([
  memberInboxItemSchema,
  agentIdentityInboxItemSchema,
  Schema.Struct({
    agentId: identity,
    sessionId: identity,
    deleted: Schema.Literal(true),
  }),
]);
/** One record carried by an Inbox row delta. */
export type MemberInboxDeltaItem = typeof memberInboxDeltaItemSchema.Type;

/** Stable identity of one Session across Agents. */
export function memberInboxKey(agentId: string, sessionId: string): string {
  return `${agentId}\u0000${sessionId}`;
}

/** The facts that identify an Inbox record, whatever its state. */
export type MemberInboxItemIdentity =
  | Readonly<{ agentId: string; sessionId: string }>
  | Pick<WorkflowReviewInboxItem, "kind" | "installationId" | "key">
  | AgentIdentityInboxItem
  | Readonly<{ kind: "unknown"; id: string }>;

/** Stable placement across review transitions; Map iterations remain distinct. */
export function memberInboxItemKey(item: MemberInboxItemIdentity): string {
  if ("kind" in item && item.kind === "agent-identity")
    return JSON.stringify([item.kind, item.agentId]);
  if ("kind" in item && item.kind === "unknown") return item.id;
  return "kind" in item
    ? JSON.stringify([
        item.kind,
        item.installationId,
        item.key.runId,
        item.key.nodeId,
        item.key.iteration,
      ])
    : memberInboxKey(item.agentId, item.sessionId);
}
