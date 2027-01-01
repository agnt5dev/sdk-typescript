/** A short SHA-256 of a value that JSON carries. */
export async function digestOf(value: unknown): Promise<string> {
  // Node 18 has no global Web Crypto. Everywhere else, edge runtimes included, it is there.
  const { subtle } = globalThis.crypto ?? (await import('node:crypto')).webcrypto;
  const bytes = new Uint8Array(await subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value))));
  return Array.from(bytes.subarray(0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
}
