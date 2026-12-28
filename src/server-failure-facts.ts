import * as z from "zod";
import { runtimeCancellationCodes } from "./failure-facts.js";
import { readDiagnostic as read } from "./internal/diagnostic-read.js";

/**
 * The one line a cancelled operation gets: a visitor leaving is expected; every
 * other reason is the host ending work of its own.
 */
export type AbandonmentLine = Readonly<
  | {
      event: "hub_request_abandoned";
      level: "info";
      code: "client_disconnected";
    }
  | {
      event: "hub_work_cancelled";
      level: "warn";
      code: Exclude<
        (typeof runtimeCancellationCodes)[number],
        "client_disconnected"
      >;
    }
>;

function createAbandonmentState() {
  return {
    retainedAbandonments: new WeakMap<object, readonly Error[]>(),
    reportedAbandonments: new WeakSet<Error | Request>(),
    diagnosticObjectSchema: z.instanceof(Object),
    aggregateCausesSchema: z.object({ errors: z.array(z.unknown()).min(1) }),
    // celld's typed rejection of I/O whose event it ended.
    cancelledIoSchema: z.object({
      name: z.literal("EventCancelledError"),
      code: z.enum(runtimeCancellationCodes),
    }),
    d1ErrorSchema: z.object({ message: z.string().regex(/^D1_ERROR: /u) }),
  };
}

// Catalog parsers are also used in browsers. Keep server state behind its
// first use so unused server diagnostics disappear from those import graphs.
let state: ReturnType<typeof createAbandonmentState> | undefined;
function abandonmentState() {
  return (state ??= createAbandonmentState());
}

/**
 * Establish runtime-origin evidence at an owned D1/storage rejection boundary.
 * Accept the runtime's typed cancellation or its immediate D1_ERROR wrapper;
 * neither messages nor deeper causes establish this evidence.
 */
export function markStorageRequestAbandonment(cause: unknown): boolean {
  const { retainedAbandonments, cancelledIoSchema, d1ErrorSchema } =
    abandonmentState();
  const marked = read(() => {
    if (!(cause instanceof Error)) return false;
    if (cancelledIoSchema.safeParse(cause).success) {
      retainedAbandonments.set(cause, [cause]);
      return true;
    }
    if (!d1ErrorSchema.safeParse(cause).success) return false;
    const underlying = cause.cause;
    if (
      !(underlying instanceof Error) ||
      !cancelledIoSchema.safeParse(underlying).success
    )
      return false;
    retainedAbandonments.set(cause, [cause, underlying]);
    retainedAbandonments.set(underlying, [underlying]);
    return true;
  });
  return marked.kind === "read" && marked.value;
}

/** Runtime-owned I/O rejected because its originating request has ended. */
function abandonedCauses(
  cause: unknown,
  depth = 0,
): readonly Error[] | undefined {
  const found = read(() => readAbandonedCauses(cause, depth));
  return found.kind === "read" ? found.value : undefined;
}

function readAbandonedCauses(
  cause: unknown,
  depth: number,
): readonly Error[] | undefined {
  if (depth > 8) return undefined;
  const {
    retainedAbandonments,
    diagnosticObjectSchema,
    aggregateCausesSchema,
  } = abandonmentState();
  const object = diagnosticObjectSchema.safeParse(cause);
  if (object.success) {
    const retained = retainedAbandonments.get(object.data);
    if (retained !== undefined) return retained;
  }
  if (!(cause instanceof Error)) return undefined;
  if (cause instanceof AggregateError) {
    const aggregate = aggregateCausesSchema.safeParse(cause);
    if (!aggregate.success) return undefined;
    const nested = aggregate.data.errors.map((cause) =>
      abandonedCauses(cause, depth + 1),
    );
    if (nested.some((errors) => errors === undefined)) return undefined;
    return [cause, ...nested.flatMap((errors) => errors ?? [])];
  }
  // Propagate established storage identity through wrappers; never inspect
  // their message text, which can originate from an App or MCP server.
  const nested = abandonedCauses(cause.cause, depth + 1);
  return nested === undefined ? undefined : [cause, ...nested];
}

/**
 * The line for established cancellation evidence, or nothing. The host's own
 * reason wins over a visitor's among several causes.
 */
function abandonmentLine(
  causes: readonly Error[],
): AbandonmentLine | undefined {
  const { cancelledIoSchema } = abandonmentState();
  let line: AbandonmentLine | undefined;
  for (const cause of causes) {
    const typed = read(() => cancelledIoSchema.safeParse(cause));
    if (typed.kind !== "read" || !typed.value.success) continue;
    const { code } = typed.value.data;
    if (code !== "client_disconnected")
      return { event: "hub_work_cancelled", level: "warn", code };
    line = { event: "hub_request_abandoned", level: "info", code };
  }
  return line;
}

/** A visitor leaving also needs a present request to be aborted. */
function cancellationOf(request: Request | undefined, cause: unknown) {
  const causes = abandonedCauses(cause);
  if (causes === undefined) return undefined;
  const line = abandonmentLine(causes);
  if (
    line?.code === "client_disconnected" &&
    request !== undefined &&
    !request.signal.aborted
  )
    return undefined;
  return line === undefined ? undefined : { line, causes };
}

/** Trusted storage evidence that the visitor left; a present request must also be aborted. */
export function abandonedByClient(
  request: Request | undefined,
  cause?: unknown,
): boolean {
  return cancellationOf(request, cause)?.line.code === "client_disconnected";
}

/**
 * Own cancellation classification and report it once as a failure crosses
 * wrappers. The caller supplies its normal log writer and writes the line's
 * event, level and code; messages never become log fields. Returns true even
 * when an earlier boundary already reported this rejection.
 */
export function reportAbandonedRequest(
  cause: unknown,
  report: (line: AbandonmentLine) => void,
  request?: Request,
): boolean {
  const cancellation = cancellationOf(request, cause);
  if (cancellation === undefined) return false;
  const { reportedAbandonments } = abandonmentState();
  const identities =
    request === undefined
      ? cancellation.causes
      : [request, ...cancellation.causes];
  const reported = identities.some((identity) =>
    reportedAbandonments.has(identity),
  );
  for (const identity of identities) reportedAbandonments.add(identity);
  if (!reported) report(cancellation.line);
  return true;
}

/**
 * Report a visitor who left a request whose answer carries no cause, unless an
 * earlier boundary already reported this request.
 */
export function reportAbandonedAnswer(
  request: Request,
  report: () => void,
): void {
  const { reportedAbandonments } = abandonmentState();
  if (reportedAbandonments.has(request)) return;
  reportedAbandonments.add(request);
  report();
}

/**
 * Keep abandonment diagnostics when an adapter closes an exception to a typed
 * failure. The value and its public shape stay unchanged; no exception detail
 * crosses the catalog contract or serialization boundary.
 */
export function retainRequestAbandonment<Value extends object>(
  cause: unknown,
  value: Value,
): Value {
  const errors = abandonedCauses(cause);
  if (errors !== undefined)
    abandonmentState().retainedAbandonments.set(value, errors);
  return value;
}
