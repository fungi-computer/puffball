export type DiagnosticRead<Value> =
  Readonly<{ kind: "read"; value: Value }> | Readonly<{ kind: "unreadable" }>;

/** One read of a possibly hostile error: a getter that throws is `unreadable`, never a rejection. */
export function readDiagnostic<Value>(
  from: () => Value,
): DiagnosticRead<Value> {
  try {
    return { kind: "read", value: from() };
  } catch {
    return { kind: "unreadable" };
  }
}
