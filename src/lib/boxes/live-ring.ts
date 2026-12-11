import { RING_BYTES } from './live-types';

/** Bounded scrollback: the newest RING_BYTES of the screen's bytes. */
export class Ring {
    private chunks: Buffer[] = [];
    private size = 0;
    constructor(private max = RING_BYTES) {}
    push(data: Buffer): void {
        if (data.length === 0) return;
        if (data.length >= this.max) { this.chunks = [Buffer.from(data.subarray(data.length - this.max))]; this.size = this.max; return; }
        this.chunks.push(Buffer.from(data));
        this.size += data.length;
        while (this.chunks.length > 1 && this.size - this.chunks[0].length >= this.max) this.size -= this.chunks.shift()!.length;
        if (this.size > this.max) {
            const first = this.chunks[0];
            const cut = this.size - this.max;
            this.chunks[0] = first.subarray(cut);
            this.size -= cut;
        }
    }
    snapshot(): Buffer { return Buffer.concat(this.chunks); }
    get length(): number { return this.size; }
    clear(): void { this.chunks = []; this.size = 0; }
}

/** A token bucket: `rate` a second, `burst` at once. */
export class Bucket {
    private tokens: number;
    private last: number;
    constructor(private rate: number, private burst: number, now = Date.now()) { this.tokens = burst; this.last = now; }
    take(now = Date.now()): boolean {
        this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate);
        this.last = now;
        if (this.tokens < 1) return false;
        this.tokens -= 1;
        return true;
    }
}
