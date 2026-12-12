import * as z from "zod";
import { readDiagnostic as read } from "./internal/diagnostic-read.js";

function createAbandonmentState() {
  return {
    retainedAbandonments: new WeakMap<object, readonly Error[]>(),
    reportedAbandonments: new WeakSet<Error | Request>(),
    diagnosticObjectSchema: z.instanceof(Object),
    aggregateCausesSchema: z.object({ errors: z.array(z.unknown()).min(1) }),
    // celld's reject_orphaned_io message, not its cross-request misuse error.
    abandonedIoSchema: z.object({
      message: z.literal(
        "Cannot perform I/O on behalf of a different request: the request that started this I/O has ended. I/O created by one request cannot be awaited from another.",
      ),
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
 * Accept the exact orphaned-I/O rejection or its immediate D1_ERROR wrapper;
 * neither outside messages nor deeper cause text establish this evidence.
 */
export function markStorageRequestAbandonment(cause: unknown): boolean {
  const { retainedAbandonments, abandonedIoSchema, d1ErrorSchema } =
    abandonmentState();
  const marked = read(() => {
    if (!(cause instanceof Error)) return false;
    if (abandonedIoSchema.safeParse(cause).success) {
      retainedAbandonments.set(cause, [cause]);
      return true;
    }
    if (!d1ErrorSchema.safeParse(cause).success) return false;
    const underlying = cause.cause;
    if (
      !(underlying instanceof Error) ||
      !abandonedIoSchema.safeParse(underlying).success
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

/** Trusted storage evidence identifies abandonment; a present request must also be aborted. */
export function abandonedByClient(
  request: Request | undefined,
  cause?: unknown,
): boolean {
  if (request !== undefined && !request.signal.aborted) return false;
  return abandonedCauses(cause) !== undefined;
}

/**
 * Own abandonment classification and report it once as a failure crosses wrappers.
 * The caller supplies its normal log writer; messages never become log fields.
 * Returns true even when an earlier boundary already reported this rejection.
 */
export function reportAbandonedRequest(
  cause: unknown,
  report: () => void,
  request?: Request,
): boolean {
  if (!abandonedByClient(request, cause)) return false;
  const { reportedAbandonments } = abandonmentState();
  const errors =
    abandonedCauses(cause) ?? (cause instanceof Error ? [cause] : []);
  const identities = request === undefined ? errors : [request, ...errors];
  const reported = identities.some((identity) =>
    reportedAbandonments.has(identity),
  );
  for (const identity of identities) reportedAbandonments.add(identity);
  if (!reported) report();
  return true;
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
