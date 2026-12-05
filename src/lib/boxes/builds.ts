import type Redis from 'ioredis';

/**
 * Which build each box runs, as boxd last saw it (docs/agent-boxes.md, "Versioned"). The box image
 * carries a build ID (scripts/box-build-id.sh: a hash of agora-host, agora-mcp and box/), and so
 * does every container made from it. A stack upgrade that changes one of them gives the image a new
 * ID under the same box/VERSION, and boxd rebuilds each box onto it. Settings shows both, so
 * "image v9" no longer hides whether a box already runs the upgraded code.
 *
 * boxd writes this to Redis after every pass and the API reads it. It is display only: boxd decides
 * from Docker's own labels, never from this. The key expires, so a boxd that stopped reports nothing.
 */
export const BOX_BUILDS_KEY = 'agora:boxd:builds';
const TTL_SECONDS = 120;
const BUILD = /^[0-9A-Za-z._-]{1,64}$/;
const BOX_ID = /^[0-9A-Za-z]{26}$/;

export interface BoxBuildReport {
    /** The current image's build ID; null: the image has none (built without AGORA_BOX_BUILD). */
    current: string | null;
    /** Per box ID: its container's build ID; null: the container has none. */
    boxes: Record<string, string | null>;
}

const clean = (v: unknown): string | null => (typeof v === 'string' && BUILD.test(v) ? v : null);

export async function writeBoxBuilds(redis: Pick<Redis, 'set'>, report: BoxBuildReport): Promise<void> {
    await redis.set(BOX_BUILDS_KEY, JSON.stringify(report), 'EX', TTL_SECONDS);
}

/** What boxd last reported; null when it reported nothing lately or Redis can't be read. */
export async function readBoxBuilds(redis: Pick<Redis, 'get'>): Promise<BoxBuildReport | null> {
    let raw: string | null;
    try {
        raw = await redis.get(BOX_BUILDS_KEY);
    } catch {
        return null;
    }
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as { current?: unknown; boxes?: unknown };
        const boxes: Record<string, string | null> = {};
        if (parsed.boxes && typeof parsed.boxes === 'object') {
            for (const [id, build] of Object.entries(parsed.boxes as Record<string, unknown>)) {
                if (BOX_ID.test(id)) boxes[id] = clean(build);
            }
        }
        return { current: clean(parsed.current), boxes };
    } catch {
        return null;
    }
}

/**
 * The two fields a box shows: `build` (its container's, shortened by the UI) and `buildCurrent`:
 * true when it runs the image's current build, false when boxd will rebuild it, null when that
 * can't be told (no report, the image has no build ID, or boxd has not looked at this box yet).
 */
export function boxBuildFields(report: BoxBuildReport | null, boxId: string): { build: string | null; buildCurrent: boolean | null } {
    if (!report || !(boxId in report.boxes)) return { build: null, buildCurrent: null };
    const build = report.boxes[boxId];
    return { build, buildCurrent: report.current === null ? null : build === report.current };
}
