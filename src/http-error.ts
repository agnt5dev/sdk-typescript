/** An error for a refused request, with the HTTP status for code that acts on it. */
export function httpError(statusCode: number, message: string): Error {
  return Object.assign(new Error(`HTTP ${statusCode}: ${message}`), { statusCode });
}

/** A 503: the server can't answer for now, which says nothing about the run. */
export function isServiceUnavailable(error: unknown): boolean {
  return error instanceof Error && (error as { statusCode?: unknown }).statusCode === 503;
}
