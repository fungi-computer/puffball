import * as Schema from "effect/Schema";

const identity = Schema.String.pipe(
  Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
);
/** Workflow pushes keep starting one trigger: which, by name, and how often. */
export const workflowChainNoticeSchema = Schema.Struct({
  kind: Schema.Literal("workflow-chain"),
  dispositionId: Schema.String.pipe(
    Schema.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  ),
  installationId: identity,
  workflowId: identity,
  triggerId: identity,
  workflowName: identity,
  triggerName: identity,
  runs: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
});
export type WorkflowChainNotice = Schema.Schema.Type<
  typeof workflowChainNoticeSchema
>;
