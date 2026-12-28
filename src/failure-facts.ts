import { readDiagnostic as read } from "./internal/diagnostic-read.js";
import * as z from "zod";

/** Diagnostic-only decoder for D1/SQLite's textual error representation.
 * It emits a closed category, never text; failures still reject unchanged. */
const storageCategorySchema = z
  .object({
    message: z
      .string()
      .transform((text) => text.slice(0, 512))
      .pipe(
        z.union([
          z
            .string()
            .regex(/timeout exceeded when trying to connect/iu)
            .transform(() => "pool_timeout"),
          z
            .string()
            .regex(/too many clients|remaining connection slots/iu)
            .transform(() => "too_many_connections"),
          z
            .string()
            .regex(/connection terminated|socket hang up|ECONNRESET/iu)
            .transform(() => "connection_lost"),
          z
            .string()
            .regex(/ECONNREFUSED|ENOTFOUND|EAI_AGAIN/iu)
            .transform(() => "unreachable"),
          z
            .string()
            .regex(/too many API requests|too many subrequests/iu)
            .transform(() => "request_limit"),
          z
            .string()
            .regex(
              /exceeded timeout|timed out|queued for too long|overloaded/iu,
            )
            .transform(() => "timeout"),
          z
            .string()
            .regex(/object to be reset|network connection lost|D1 DB reset/iu)
            .transform(() => "reset"),
          z
            .string()
            .regex(/no such column/iu)
            .transform(() => "missing_column"),
          z
            .string()
            .regex(/no such table/iu)
            .transform(() => "missing_table"),
          z
            .string()
            .regex(/SQLITE_CONSTRAINT|constraint failed/iu)
            .transform(() => "constraint"),
          z
            .string()
            .regex(/SQLITE_BUSY|database is locked/iu)
            .transform(() => "busy"),
          z
            .string()
            .regex(/SQLITE_TOOBIG|row too large|response too large/iu)
            .transform(() => "size_limit"),
          z
            .string()
            .regex(/CPU time limit/iu)
            .transform(() => "cpu_limit"),
          z
            .string()
            .regex(/D1_ERROR|SQLITE_ERROR/iu)
            .transform(() => "database_error"),
        ]),
      ),
  })
  .transform(({ message }) => message);

// Only the shapes a real driver sets: a Node system error (ECONNRESET) or a
// Postgres SQLSTATE (57P01). Any other `code` string is not ours to log.
/** Why the runtime cancelled an event's pending I/O (celld's closed codes). */
export const runtimeCancellationCodes = [
  "client_disconnected",
  "runtime_shutdown",
  "deployment_retired",
  "wait_until_deadline",
  "event_ended",
] as const;

const hostCancellationSchema = z.object({
  code: z.enum(runtimeCancellationCodes).exclude(["client_disconnected"]),
});

/** The code of a cancellation the host made itself, or nothing. */
export function hostCancellationCode(cause: unknown) {
  const host = read(() => hostCancellationSchema.safeParse(cause));
  return host.kind === "read" && host.value.success
    ? host.value.data.code
    : undefined;
}

/**
 * Whether an incoming request ended because its visitor left. celld also
 * aborts the request when the host ends it, with its own code as the reason.
 */
export function visitorLeft(signal: AbortSignal): boolean {
  return signal.aborted && hostCancellationCode(signal.reason) === undefined;
}

const withCodeSchema = z.object({
  code: z.union([
    z.enum(runtimeCancellationCodes),
    z.string().regex(/^E[A-Z0-9_]{2,31}$/u),
    z.string().regex(/^[0-9A-Z]{5}$/u),
  ]),
});
const emptyMessageSchema = z.object({ message: z.literal("") });
const frameLineSchema = z.string().regex(/^\s+at\s/u);

/**
 * The first stack frame ("fn (file:line:col)"). V8's stack opens with the
 * error's own `Name: message`, which can run over several lines, so frames are
 * read only after that exact header; a stack that does not start with it (a
 * runtime that formats it otherwise) names no frame. The query a bundler URL
 * may carry is cut.
 */
function thrownAt(cause: Error): string | undefined {
  const stack = cause.stack ?? "";
  // The built-in rendering, not an override: a `toString` that returns "" or
  // "Error" would make every line of a message look like a frame.
  const header = Error.prototype.toString.call(cause);
  if (!stack.startsWith(header)) return undefined;
  const frame = stack
    .slice(header.length)
    .split("\n")
    .find((line) => frameLineSchema.safeParse(line).success);
  return frame === undefined
    ? undefined
    : frame
        .trim()
        .replace(/^at\s+/u, "")
        .replace(/\?[^)\s:]*/gu, "")
        .slice(0, 160);
}

const nameSchema = z.string().regex(/^[A-Za-z_$][\w$.]{0,63}$/u);

/** What a failure says about itself without its message: classes and places, never text. */
export type FailureFacts = {
  /** A closed category read from the message of a driver or storage error. */
  storageCategory?: string;
  /** A driver's own error code (ECONNRESET, a Postgres SQLSTATE), never text. */
  errorCode?: string;
  /** The error had no message at all, so there is nothing more to name. */
  emptyMessage?: true;
  /** Where it was thrown: the first stack frame, never the message. */
  thrownAt?: string;
  /** A rejected input's failing field paths and issue codes, never its values. */
  issues?: readonly Readonly<{ path: string; code: string }>[];
};

const maxIssues = 10;
const maxIssuePathSegments = 6;
/** Without the schema's own names, only short plain field names may be written. */
const fieldNameSchema = z.string().regex(/^[a-z][A-Za-z]{0,23}$/u);
const indexSchema = z.number().int().nonnegative();

/**
 * Each failing path and its Zod issue code, never the rejected value or the
 * issue message. A segment is written only when it is an index, one of the
 * schema's own `schemaKeys`, or (with no `schemaKeys`) a short plain field name;
 * anything else is "*". Digits, underscores, long or non-name keys (token- or
 * email-shaped) never leak; a short plain-word key (a username) still passes.
 * More than ten issues end in a "+N more" entry.
 */
export function describeZodIssues(
  error: z.ZodError,
  schemaKeys?: ReadonlySet<string>,
): readonly Readonly<{ path: string; code: string }>[] {
  const named = (segment: PropertyKey) =>
    schemaKeys === undefined
      ? fieldNameSchema.safeParse(segment).success
      : schemaKeys.has(String(segment));
  const issues = error.issues.slice(0, maxIssues).map((issue) => ({
    path:
      issue.path
        .slice(0, maxIssuePathSegments)
        .map((segment) =>
          indexSchema.safeParse(segment).success || named(segment)
            ? String(segment)
            : "*",
        )
        .join(".") || "(root)",
    code: issue.code,
  }));
  const more = error.issues.length - issues.length;
  return more > 0
    ? [...issues, { path: `+${String(more)} more`, code: "truncated" }]
    : issues;
}

/**
 * The facts of one error that are safe to write down: a closed category, the
 * driver's code, whether the message was empty and the throwing frame (the last
 * three only when `located`: an event that must name a bare failure). Callers
 * add the error's name and its nested cause.
 */
export function describeFailureFacts(
  cause: Error,
  located: boolean,
): FailureFacts {
  const facts: FailureFacts = {};
  // Each fact is its own read: a getter that throws costs that fact only.
  const issues = read(() =>
    cause instanceof z.ZodError ? describeZodIssues(cause) : undefined,
  );
  if (issues.kind === "read" && issues.value !== undefined)
    facts.issues = issues.value;
  const storage = read(() => storageCategorySchema.safeParse(cause));
  if (storage.kind === "read" && storage.value.success)
    facts.storageCategory = storage.value.data;
  if (!located) return facts;
  const empty = read(() => emptyMessageSchema.safeParse(cause).success);
  if (empty.kind === "read" && empty.value) facts.emptyMessage = true;
  const code = read(() => withCodeSchema.safeParse(cause));
  if (code.kind === "read" && code.value.success)
    facts.errorCode = code.value.data.code;
  const site = read(() => thrownAt(cause));
  if (site.kind === "read" && site.value !== undefined)
    facts.thrownAt = site.value;
  return facts;
}

/** One error and its causes as an event may carry them: class, facts, nested cause. */
export type FailureChain = FailureFacts & {
  /** `error` for an Error, `non-error` for anything else thrown. */
  kind: "error" | "non-error";
  /** The error class, so a bare failure still says what kind it was. */
  name?: string;
  /** The error this one wraps, to three levels. */
  cause?: FailureChain;
};

/**
 * {@link describeFailureFacts} for an error and its nested causes, always
 * located. It never throws: a getter on the error that throws (name, stack,
 * message, cause) costs that one fact, not the answer its caller is giving or
 * the facts read from the other properties.
 */
export function describeFailureChain(cause: unknown, depth = 0): FailureChain {
  // Even the class test reads the prototype, which a hostile proxy can refuse.
  const isError = read(() => cause instanceof Error);
  if (isError.kind !== "read" || !isError.value) return { kind: "non-error" };
  if (!(cause instanceof Error)) return { kind: "non-error" };
  const chain: FailureChain = { kind: "error" };
  const name = read(() => nameSchema.safeParse(cause.name));
  if (name.kind === "read" && name.value.success) chain.name = name.value.data;
  Object.assign(chain, describeFailureFacts(cause, true));
  const wrapped = read(() => cause.cause);
  if (wrapped.kind === "read" && wrapped.value !== undefined && depth < 3)
    chain.cause = describeFailureChain(wrapped.value, depth + 1);
  return chain;
}
