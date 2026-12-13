/** One JSON line per event on stdout; Docker keeps and rotates it. */
export function log(event: string, fields: Record<string, unknown> = {}) {
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`);
}

export const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
