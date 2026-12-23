import * as Schema from "effect/Schema";
import * as Option from "effect/Option";

const reasons = [
  "repository_shared",
  "unowned_fork",
  "unfinished_fork",
] as const;

/** Closed reasons an operator may receive from App Release erasure. */
export const appReleaseErasureRefusalReasonSchema = Schema.Literals(reasons);

const messages = {
  repository_shared:
    "Artifacts repository is shared with another Team. An operator must resolve custody before erasure.",
  unowned_fork:
    "Artifacts repository has descendant forks outside this Team's plan. An operator must resolve unfinished requests; another Team's fork stays protected. Keep the Team suspended.",
  unfinished_fork:
    "An operator must resolve this unregistered App fork before erasure. Keep the Team suspended; an erasure journal prevents reopening it.",
} as const;
const messageSchema = Schema.Literals(
  reasons.map((reason) => messages[reason]),
);

/** A closed, safe hold; no provider response or recovery secret is included. */
export class AppReleaseErasureRefusal extends Error {
  constructor(
    readonly reason: Schema.Schema.Type<
      typeof appReleaseErasureRefusalReasonSchema
    >,
  ) {
    super(messages[reason]);
    this.name = "AppReleaseErasureRefusal";
  }
}

/** Recover only an owned refusal when RPC has kept its message but lost its class. */
export function decodeAppReleaseErasureRefusal(
  cause: unknown,
): AppReleaseErasureRefusal | null {
  if (!(cause instanceof Error)) return null;
  const parsed = Schema.decodeUnknownOption(messageSchema)(cause.message);
  if (Option.isNone(parsed)) return null;
  const reason = reasons.find((value) => messages[value] === parsed.value);
  return reason === undefined ? null : new AppReleaseErasureRefusal(reason);
}
