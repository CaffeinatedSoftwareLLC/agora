/** The short `code` of an error (pg, Node), or 'unknown'. Logs carry this, never the message: messages can name hosts, users or input. */
export function errorCode(err: unknown): string {
    return (err as { code?: string } | null)?.code ?? 'unknown';
}
