import * as Schema from "effect/Schema";
const identity = Schema.String.pipe(
  Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
);
/** A version merged into a project is not installed: it broke, or it waits. */
export const buildOnMergeNoticeSchema = Schema.Struct({
  kind: Schema.Literal("build-on-merge"),
  dispositionId: Schema.String.pipe(
    Schema.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  ),
  appId: identity,
  displayName: identity,
  repository: identity,
  outcome: Schema.Literals(["failed", "waiting"]),
  /** Why, in the builder's own words; only members read it. */
  reason: Schema.optional(
    Schema.String.pipe(Schema.check(Schema.isMaxLength(512))),
  ),
});
export type BuildOnMergeNotice = Schema.Schema.Type<
  typeof buildOnMergeNoticeSchema
>;
