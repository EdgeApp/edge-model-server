/** What went wrong as a fixed word for the log: an error's code, or its name. Never its message, which can quote a request. */
export function errorWord(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown'
  if (error.cause instanceof Error) return errorWord(error.cause)
  const { code } = error as { code?: unknown }
  return typeof code === 'string' ? code : error.name
}
