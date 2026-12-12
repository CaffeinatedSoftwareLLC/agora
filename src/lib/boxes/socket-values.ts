/** Small checks on values that arrive on a live or shell socket, shared by both hubs and their handshakes. */

export const isBytes = (d: unknown): d is Buffer | Uint8Array => d instanceof Uint8Array;
/** A terminal size: an integer from 1 to `max`, else null. */
export const dims = (v: unknown, max: number) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= max ? v as number : null;
export const intOrNull = (v: unknown) => v === null || v === undefined ? null : Number(v);
