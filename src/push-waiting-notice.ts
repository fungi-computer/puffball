import * as Schema from "effect/Schema";
const identity = Schema.String.pipe(
  Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
);
/** Git holds a push that the App made for it has not been able to take in yet. */
export const pushWaitingNoticeSchema = Schema.Struct({
  kind: Schema.Literal("push-waiting"),
  dispositionId: Schema.String.pipe(
    Schema.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  ),
  appId: identity,
  displayName: identity,
  repository: identity,
});
export type PushWaitingNotice = Schema.Schema.Type<
  typeof pushWaitingNoticeSchema
>;
