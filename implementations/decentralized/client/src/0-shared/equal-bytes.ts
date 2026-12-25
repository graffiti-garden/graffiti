export function equalBytes(a: Uint8Array, b: Uint8Array) {
  return a === b || (a.length === b.length && a.every((byte, i) => byte === b[i]));
}
