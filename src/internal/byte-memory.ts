/**
 * Values that can never go stale, held up to a number of bytes. The least
 * recently used leave first; a value larger than the bound is never held.
 */
export function createByteMemory<Value extends object>(maxBytes: number) {
  const held = new Map<
    string,
    Readonly<{ value: Value; byteLength: number }>
  >();
  let total = 0;
  const forget = (key: string) => {
    total -= held.get(key)?.byteLength ?? 0;
    held.delete(key);
  };
  const remember = (key: string, value: Value, byteLength: number) => {
    forget(key);
    if (byteLength > maxBytes) return;
    held.set(key, { value, byteLength });
    total += byteLength;
    for (const oldest of held.keys()) {
      if (total <= maxBytes) break;
      forget(oldest);
    }
  };
  return {
    remember,
    recall: (key: string): Value | undefined => {
      const known = held.get(key);
      if (known === undefined) return undefined;
      remember(key, known.value, known.byteLength);
      return known.value;
    },
  };
}
