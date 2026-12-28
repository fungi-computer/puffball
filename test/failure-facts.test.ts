import {
  abandonedByClient,
  reportAbandonedRequest,
  markStorageRequestAbandonment,
} from "../src/server-failure-facts.js";
import { createD1AppReleaseStore } from "../src/cloudflare.js";
import { createAppReleaseCatalog, parseReleaseId } from "../src/index.js";
import { describe, afterEach, expect, it, vi } from "vitest";
import * as z from "zod";
import {
  describeFailureChain,
  visitorLeft,
  describeFailureFacts,
  describeZodIssues,
} from "../src/failure-facts.js";
import { reportFailure } from "../src/internal/failure.js";

afterEach(() => vi.restoreAllMocks());

it("never reads a frame out of a multi-line message", () => {
  const chain = describeFailureChain(
    new Error('Invalid handle "x\n    at user@example.com token=sk_live_ABC"'),
  );
  expect(JSON.stringify(chain)).not.toContain("user@example.com");
  expect(JSON.stringify(chain)).not.toContain("sk_live");
  expect(chain.thrownAt).toContain("failure-facts.test");
});

it("names no frame when the stack does not open with the error's own header", () => {
  const failure = new Error("x");
  failure.stack = "something else\n    at secret (token=abc)";
  expect(describeFailureFacts(failure, true).thrownAt).toBeUndefined();
});

it.each([
  ["D1_ERROR: Network connection lost.", "reset"],
  [
    "D1 DB storage operation exceeded timeout which caused object to be reset.",
    "timeout",
  ],
  ["D1_ERROR: no such table: private", "missing_table"],
  [
    "D1_ERROR: UNIQUE constraint failed: private.value (SQLITE_CONSTRAINT)",
    "constraint",
  ],
])(
  "gives a D1 failure %j the closed category %s, without its text",
  (message, category) => {
    const chain = describeFailureChain(new Error(message));
    expect(chain.storageCategory).toBe(category);
    expect(JSON.stringify(chain)).not.toContain("private");
  },
);

it("says when the error had no message, and names its nested cause", () => {
  const chain = describeFailureChain(
    new Error("", {
      cause: Object.assign(new Error("x"), { code: "ECONNRESET" }),
    }),
  );
  expect(chain).toMatchObject({
    kind: "error",
    name: "Error",
    emptyMessage: true,
    cause: { kind: "error", errorCode: "ECONNRESET" },
  });
});

it("logs only a Node or SQLSTATE code", () => {
  const code = (value: string) =>
    describeFailureFacts(Object.assign(new Error("x"), { code: value }), true)
      .errorCode;
  expect(code("ECONNRESET")).toBe("ECONNRESET");
  expect(code("57P01")).toBe("57P01");
  expect(code("AKIAIOSFODNN7EXAMPLE")).toBeUndefined();
});

it("names a failed App Release store call by its category and frame, never its message", () => {
  const lines: string[] = [];
  vi.spyOn(console, "error").mockImplementation((line: string) => {
    lines.push(line);
  });
  reportFailure(
    "persist App Release operation",
    new Error("D1_ERROR: Network connection lost. private-artifact-body"),
  );
  const event = z
    .object({
      event: z.literal("app_release_operation_failed"),
      operation: z.string(),
      causeKind: z.string(),
      cause: z.object({
        name: z.string(),
        storageCategory: z.string(),
        thrownAt: z.string(),
      }),
    })
    .parse(JSON.parse(lines[0] ?? "{}"));
  expect(event.cause.storageCategory).toBe("reset");
  expect(event.cause.name).toBe("Error");
  expect(lines[0]).not.toContain("private-artifact-body");
});

it("never throws, whichever accessor of the error throws", () => {
  const hostile = (property: "stack" | "name" | "cause" | "message") => {
    const failure = new Error("x");
    Object.defineProperty(failure, property, {
      get() {
        throw new Error("hostile getter");
      },
    });
    return failure;
  };
  for (const property of ["stack", "name", "cause", "message"] as const) {
    const chain = describeFailureChain(hostile(property));
    expect(chain.kind).toBe("error");
  }
  // The rest of the chain survives the one hostile read.
  expect(describeFailureChain(hostile("stack")).name).toBe("Error");
  // A throwing name also fails the stack header, so that error names no frame.
  expect(describeFailureChain(hostile("name")).thrownAt).toBeUndefined();
  const nested = new Error("outer", { cause: hostile("stack") });
  expect(describeFailureChain(nested).cause?.kind).toBe("error");
  // A throwing getter on the wrapped error cannot reject its reporter either.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  expect(() => {
    reportFailure("persist App Release operation", hostile("stack"));
  }).not.toThrow();
});

it("builds the stack header the built-in way, so a toString override cannot expose message lines", () => {
  for (const rendered of ["", "Error"]) {
    const failure = new Error(
      'bad "x\n    at user@example.com token=sk_live_ABC"',
    );
    failure.toString = () => rendered;
    const chain = describeFailureChain(failure);
    expect(JSON.stringify(chain)).not.toContain("user@example.com");
    expect(JSON.stringify(chain)).not.toContain("sk_live");
  }
});

it.each([
  ["Error", "Error"],
  ["AppInstanceError", "AppInstanceError"],
  ["Pg.Error$1", "Pg.Error$1"],
  ["user@example.com token=sk_live_ABC", undefined],
  ["", undefined],
  ["x".repeat(65), undefined],
])("bounds the logged class name %j", (name, expected) => {
  const failure = new Error("x");
  failure.name = name;
  expect(describeFailureChain(failure).name).toBe(expected);
});

it("keeps every fact whose own read works when another property throws", () => {
  const withGetter = (property: "stack" | "message" | "name") => {
    const failure = Object.assign(
      new Error("D1_ERROR: Network connection lost."),
      { code: "ECONNRESET" },
    );
    Object.defineProperty(failure, property, {
      get() {
        throw new Error("hostile getter");
      },
    });
    return failure;
  };
  // A throwing stack costs the frame only.
  expect(describeFailureChain(withGetter("stack"))).toEqual({
    kind: "error",
    name: "Error",
    storageCategory: "reset",
    errorCode: "ECONNRESET",
  });
  // A throwing message costs the category and the frame (the stack header
  // reads it), not the driver code or the class.
  expect(describeFailureChain(withGetter("message"))).toEqual({
    kind: "error",
    name: "Error",
    errorCode: "ECONNRESET",
  });
  // A throwing name costs the class and the frame, not the category or code.
  expect(describeFailureChain(withGetter("name"))).toEqual({
    kind: "error",
    storageCategory: "reset",
    errorCode: "ECONNRESET",
  });
  // describeFailureFacts is safe on its own, for callers that read one error.
  expect(describeFailureFacts(withGetter("stack"), true)).toEqual({
    storageCategory: "reset",
    errorCode: "ECONNRESET",
  });
});

it("treats a value that refuses the class test as not an error, never a rejection", () => {
  const refusing = new Proxy(new Error("x"), {
    getPrototypeOf() {
      throw new Error("hostile prototype");
    },
  });
  expect(describeFailureChain(refusing)).toEqual({ kind: "non-error" });
});

it("names a rejected input's failing paths and issue codes, never its values or record keys", () => {
  const schema = z.object({
    amount: z.number(),
    items: z.array(z.object({ id: z.string() })),
    labels: z.record(z.string(), z.number()),
  });
  const parsed = schema.safeParse({
    amount: "secret-value-123",
    items: [{ id: 7 }],
    labels: { "alice@example.com": "x" },
  });
  if (parsed.success) throw new Error("fixture must fail");
  const facts = describeFailureFacts(parsed.error, false);
  expect(facts.issues).toEqual([
    { path: "amount", code: "invalid_type" },
    { path: "items.0.id", code: "invalid_type" },
    { path: "labels.*", code: "invalid_type" },
  ]);
  expect(JSON.stringify(facts)).not.toContain("secret-value-123");
  expect(JSON.stringify(facts)).not.toContain("alice@example.com");
});

it("keeps a rejected input's paths through a wrapped cause", () => {
  const parsed = z.object({ ref: z.string() }).safeParse({});
  if (parsed.success) throw new Error("fixture must fail");
  const chain = describeFailureChain(
    new Error("step failed", { cause: parsed.error }),
  );
  expect(chain.cause?.issues).toEqual([{ path: "ref", code: "invalid_type" }]);
});

it("masks token-shaped and user-chosen record keys in an issue path", () => {
  const token = ["ghp_", "0123456789abcdefABCDEF0123456789abcd"].join("");
  const parsed = z
    .object({ keys: z.record(z.string(), z.number()) })
    .safeParse({ keys: { [token]: "x", levi_roberts: "x", a1: "x" } });
  if (parsed.success) throw new Error("fixture must fail");
  const facts = describeFailureFacts(parsed.error, false);
  expect(facts.issues).toEqual([
    { path: "keys.*", code: "invalid_type" },
    { path: "keys.*", code: "invalid_type" },
    { path: "keys.*", code: "invalid_type" },
  ]);
  expect(JSON.stringify(facts)).not.toContain(token);
  expect(JSON.stringify(facts)).not.toContain("levi_roberts");
});

it("allows only the schema's own names when the caller names them", () => {
  const parsed = z.object({ amount: z.number() }).safeParse({ amount: "x" });
  if (parsed.success) throw new Error("fixture must fail");
  expect(
    describeZodIssues(parsed.error, new Set(["other"])).map(({ path }) => path),
  ).toEqual(["*"]);
  expect(
    describeZodIssues(parsed.error, new Set(["amount"])).map(
      ({ path }) => path,
    ),
  ).toEqual(["amount"]);
});

it("ends a truncated issue list with a +N more marker", () => {
  const parsed = z
    .object(
      Object.fromEntries(
        Array.from({ length: 13 }, (_, index) => [
          `field${String.fromCharCode(97 + index)}`,
          z.string(),
        ]),
      ),
    )
    .safeParse({});
  if (parsed.success) throw new Error("fixture must fail");
  const issues = describeZodIssues(parsed.error);
  expect(issues).toHaveLength(11);
  expect(issues.at(-1)).toEqual({ path: "+3 more", code: "truncated" });
});

it("reports an abandoned App Release rejection once at info", () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const infos = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const cause = Object.assign(
    new Error(
      "The client has disconnected. Cannot perform I/O on behalf of a different request: the request that started this I/O has ended. I/O created by one request cannot be awaited from another.",
    ),
    { name: "EventCancelledError", code: "client_disconnected" },
  );
  markStorageRequestAbandonment(cause);
  reportFailure("catalog read", cause);
  reportFailure("catalog boundary", new Error("D1_ERROR", { cause }));
  expect(errors).not.toHaveBeenCalled();
  expect(infos).toHaveBeenCalledTimes(1);
  expect(String(infos.mock.calls[0]?.[0])).toContain(
    '"event":"hub_request_abandoned"',
  );
});

it("keeps a real database fault in a mixed aggregate at error level", () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const infos = vi.spyOn(console, "log").mockImplementation(() => undefined);
  reportFailure(
    "catalog read",
    new AggregateError([
      Object.assign(
        new Error(
          "The client has disconnected. Cannot perform I/O on behalf of a different request: the request that started this I/O has ended. I/O created by one request cannot be awaited from another.",
        ),
        { name: "EventCancelledError", code: "client_disconnected" },
      ),
      new Error("D1_ERROR: database is locked"),
    ]),
  );
  expect(errors).toHaveBeenCalledTimes(1);
  expect(infos).not.toHaveBeenCalled();
});

it("requires storage evidence in addition to an aborted client signal", () => {
  const controller = new AbortController();
  const request = new Request("https://hub.test", {
    signal: controller.signal,
  });
  expect(abandonedByClient(request, new Error("D1_ERROR"))).toBe(false);
  controller.abort();
  expect(abandonedByClient(request)).toBe(false);
  expect(abandonedByClient(request, new Error("D1_ERROR"))).toBe(false);
});

it("retains abandonment through the real D1 store, decoder and catalog without changing the public failure", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const infos = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const cause = Object.assign(
    new Error(
      "The client has disconnected. Cannot perform I/O on behalf of a different request: the request that started this I/O has ended. I/O created by one request cannot be awaited from another.",
    ),
    { name: "EventCancelledError", code: "client_disconnected" },
  );
  const reject = () => Promise.reject(cause);
  const statement = {
    bind: () => statement,
    first: reject,
    all: reject,
    run: reject,
  };
  const catalog = createAppReleaseCatalog({
    store: createD1AppReleaseStore({ prepare: () => statement, batch: reject }),
    artifactReader: { read: () => Promise.resolve({ kind: "missing" }) },
  });
  const outcome = await Promise.allSettled([
    catalog.resolveEligibleAppMetadata(parseReleaseId("rel_abandoned")),
  ]);
  const result = outcome[0];
  expect(result.status).toBe("rejected");
  if (result.status !== "rejected" || !(result.reason instanceof Error))
    throw new Error("Expected unavailable catalog");
  expect(result.reason).toMatchObject({
    name: "AppReleaseStoreUnavailableError",
    message: "App Release store is unavailable",
  });
  expect(Object.hasOwn(result.reason, "cause")).toBe(false);
  expect(abandonedByClient(undefined, result.reason)).toBe(true);
  reportFailure("catalog outer boundary", result.reason);
  expect(errors).not.toHaveBeenCalled();
  expect(infos).toHaveBeenCalledTimes(1);
});

/** celld's rejection of I/O whose event it ended, as its js.rs builds it. */
function cancelled(reason: string, code: string): Error {
  return Object.assign(
    new Error(
      `${reason}. Cannot perform I/O on behalf of a different request: the request that started this I/O has ended. I/O created by one request cannot be awaited from another.`,
      { cause: new Error(reason) },
    ),
    { name: "EventCancelledError", code },
  );
}

const runtimeReasons = [
  ["The client has disconnected", "client_disconnected"],
  ["The runtime is shutting down", "runtime_shutdown"],
  ["The application deployment was retired", "deployment_retired"],
  ["Background work exceeded its 30000ms limit", "wait_until_deadline"],
  ["The event that started this I/O has ended", "event_ended"],
] as const;

describe.each(runtimeReasons)("%s (%s)", (reason, code) => {
  const left = code === "client_disconnected";
  const line = left
    ? { event: "hub_request_abandoned", level: "info", code }
    : { event: "hub_work_cancelled", level: "warn", code };

  it.each(["bare", "D1-wrapped"])("writes one named line, %s", (wrapping) => {
    const errors = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const warnings = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const infos = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const runtime = cancelled(reason, code);
    const cause =
      wrapping === "bare"
        ? runtime
        : new Error(`D1_ERROR: ${runtime.message}`, { cause: runtime });
    expect(markStorageRequestAbandonment(cause)).toBe(true);
    reportFailure("catalog read", cause);
    reportFailure("catalog boundary", new Error("outer", { cause }));
    expect(errors).not.toHaveBeenCalled();
    const [written, silent] = left ? [infos, warnings] : [warnings, infos];
    expect(silent).not.toHaveBeenCalled();
    expect(written.mock.calls.map(([text]) => String(text))).toEqual([
      JSON.stringify({ ...line, operation: "catalog read" }),
    ]);
    expect(describeFailureChain(runtime).errorCode).toBe(code);
  });

  it("needs an aborted request only for a visitor who left", () => {
    const runtime = cancelled(reason, code);
    markStorageRequestAbandonment(runtime);
    const open = new Request("https://hub.test");
    const report = vi.fn();
    expect(reportAbandonedRequest(runtime, report, open)).toBe(!left);
    expect(report.mock.calls).toEqual(left ? [] : [[line]]);
    expect(abandonedByClient(undefined, runtime)).toBe(left);
  });
});

it("names the host's own reason when it cancels beside a visitor leaving", () => {
  const causes = [
    cancelled("The client has disconnected", "client_disconnected"),
    cancelled("The runtime is shutting down", "runtime_shutdown"),
  ];
  for (const cause of causes) markStorageRequestAbandonment(cause);
  const report = vi.fn();
  reportAbandonedRequest(new AggregateError(causes), report);
  expect(report.mock.calls).toEqual([
    [{ event: "hub_work_cancelled", level: "warn", code: "runtime_shutdown" }],
  ]);
});

it("does not read an unknown code or the message alone as a cancellation", () => {
  expect(markStorageRequestAbandonment(cancelled("x", "other"))).toBe(false);
  expect(
    markStorageRequestAbandonment(
      new Error(cancelled("x", "client_disconnected").message),
    ),
  ).toBe(false);
});

it("accepts only the typed cancellation at the storage boundary and its direct D1 wrapper", () => {
  const runtime = Object.assign(
    new Error(
      "The client has disconnected. Cannot perform I/O on behalf of a different request: the request that started this I/O has ended. I/O created by one request cannot be awaited from another.",
    ),
    { name: "EventCancelledError", code: "client_disconnected" },
  );
  const direct = new Error("D1_ERROR: query failed", { cause: runtime });
  expect(
    markStorageRequestAbandonment(
      new Error("MCP connection refused: " + runtime.message),
    ),
  ).toBe(false);
  expect(
    markStorageRequestAbandonment(new Error(runtime.message + " extra")),
  ).toBe(false);
  expect(
    markStorageRequestAbandonment(
      new Error("D1_ERROR: query failed", {
        cause: new Error("outer", { cause: runtime }),
      }),
    ),
  ).toBe(false);
  expect(markStorageRequestAbandonment(direct)).toBe(true);
  expect(abandonedByClient(undefined, direct)).toBe(true);
  const controller = new AbortController();
  const request = new Request("https://hub.test", {
    signal: controller.signal,
  });
  expect(abandonedByClient(request, direct)).toBe(false);
  controller.abort();
  expect(abandonedByClient(request, direct)).toBe(true);
  expect(
    abandonedByClient(request, new Error("D1_ERROR: database is locked")),
  ).toBe(false);
});

it.each(runtimeReasons)(
  "reads an aborted request's reason: %s (%s)",
  (reason, code) => {
    const controller = new AbortController();
    expect(visitorLeft(controller.signal)).toBe(false);
    controller.abort(cancelled(reason, code));
    expect(visitorLeft(controller.signal)).toBe(code === "client_disconnected");
  },
);

it("takes an abort that states no host reason as the visitor leaving", () => {
  expect(visitorLeft(AbortSignal.abort())).toBe(true);
});
