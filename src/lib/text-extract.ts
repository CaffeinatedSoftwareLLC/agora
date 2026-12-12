import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { OOXML_MIME_BY_EXTENSION, TEXT_MIME_BY_EXTENSION } from './file-validation';
import { OFFICE_WORKER, PDF_WORKER } from './text-extract-workers';

/**
 * Text out of an uploaded file, for the decision model to read
 * (docs/planning/jev-wbs.md, C.2). Plain-text types are decoded directly; HTML loses
 * its tags and a Jupyter notebook keeps only its cell sources. PDFs go through `unpdf`
 * (MIT; a build of Mozilla's pdf.js) and Word, Excel and PowerPoint files through a
 * small zip and XML reader of our own, each in a worker thread with a time and memory
 * limit, because these files are untrusted input and parsing one can be slow.
 *
 * Everything is bounded: bytes parsed, PDF pages, zip entries and bytes unpacked,
 * characters returned. A file past a reading limit is read up to it and reported as
 * `truncated`, so callers can mark their results as partial instead of pretending the
 * whole file was read. A zip that unpacks past its limit (a zip bomb) is refused.
 *
 * Images, audio, video and archives are `unsupported`. `setImageDescriber` is where
 * a description step for images can be plugged in later; nothing sets it today.
 */

export interface ExtractLimits {
    /** Files larger than this are not parsed at all. */
    maxBytes: number;
    maxPdfPages: number;
    /** Characters of text returned at most. */
    maxChars: number;
    pdfTimeoutMs: number;
    /** Office files: entries in the zip at most. */
    maxZipEntries: number;
    /** Office files: bytes unpacked from the parts read, at most. Past it the file is refused as a likely zip bomb. */
    maxUnzippedBytes: number;
    officeTimeoutMs: number;
}

export const DEFAULT_EXTRACT_LIMITS: ExtractLimits = {
    maxBytes: 20 * 1024 * 1024,
    maxPdfPages: 50,
    maxChars: 192_000,
    pdfTimeoutMs: 20_000,
    maxZipEntries: 2_000,
    maxUnzippedBytes: 64 * 1024 * 1024,
    officeTimeoutMs: 20_000,
};

export type Extracted =
    | { ok: true; text: string; /** The file continued past what was read. */ truncated: boolean }
    | { ok: false; reason: 'unsupported' | 'empty' | 'too_large' | 'failed'; detail: string };

const TEXT_MIMES = new Set(Object.values(TEXT_MIME_BY_EXTENSION));
const NOTEBOOK_MIME = 'application/x-ipynb+json';
const OFFICE = new Map<string, { kind: 'docx' | 'xlsx' | 'pptx'; label: string }>([
    [OOXML_MIME_BY_EXTENSION.docx, { kind: 'docx', label: 'Word document' }],
    [OOXML_MIME_BY_EXTENSION.xlsx, { kind: 'xlsx', label: 'spreadsheet' }],
    [OOXML_MIME_BY_EXTENSION.pptx, { kind: 'pptx', label: 'presentation' }],
]);

/** Turns an image into a text description (a vision model, later). Null: no description available. */
export type ImageDescriber = (buffer: Buffer, mime: string) => Promise<string | null>;
let imageDescriber: ImageDescriber | null = null;
export function setImageDescriber(fn: ImageDescriber | null) { imageDescriber = fn; }

export function isExtractable(mime: string): boolean {
    return TEXT_MIMES.has(mime) || OFFICE.has(mime) || mime === 'application/pdf' || (mime.startsWith('image/') && imageDescriber !== null);
}

const NOT_UTF8: Extracted = { ok: false, reason: 'failed', detail: 'The file is not readable as UTF-8 text' };
const EMPTY: Extracted = { ok: false, reason: 'empty', detail: 'The file has no text' };

/** UTF-8 bytes as text, or null when they are mostly not UTF-8. Drops a byte-order mark and NUL characters. */
function decodeUtf8(bytes: Buffer): string | null {
    const text = new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, '');
    // Mostly replacement characters means this is not UTF-8 text
    const bad = (text.match(/�/g) ?? []).length;
    if (text.length > 0 && bad / text.length > 0.1) return null;
    return text.replace(/\u0000/g, '');
}

/** Cut to the character limit; `more` says the input was already cut before this. */
function bounded(text: string, more: boolean, limits: ExtractLimits): Extracted {
    const truncated = more || text.length > limits.maxChars;
    text = text.slice(0, limits.maxChars);
    if (!text.trim()) return EMPTY;
    return { ok: true, text, truncated };
}

function decodeText(buffer: Buffer, limits: ExtractLimits): Extracted {
    // UTF-8 is at most 4 bytes per character: no need to decode past this
    const slice = buffer.subarray(0, limits.maxChars * 4);
    const text = decodeUtf8(slice);
    if (text === null) return NOT_UTF8;
    return bounded(text, slice.length < buffer.length, limits);
}

const ENTITIES: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’',
    ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', hellip: '…', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™',
    deg: '°', times: '×', divide: '÷', plusmn: '±', euro: '€', pound: '£', cent: '¢', sect: '§', para: '¶',
};
function decodeEntities(s: string): string {
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, key: string) => {
        if (key[0] !== '#') return Object.hasOwn(ENTITIES, key.toLowerCase()) ? ENTITIES[key.toLowerCase()] : all;
        const n = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
        return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '';
    });
}

const HTML_SKIPPED = /^(script|style|noscript|template|svg|math|iframe|object)$/;
const HTML_BLOCK = /^(p|div|br|hr|h[1-6]|li|ul|ol|dl|dt|dd|tr|table|thead|tbody|section|article|main|header|footer|nav|aside|blockquote|pre|figure|figcaption|title|form|fieldset|address|details|summary)$/;

/**
 * The visible text of an HTML page: tags, comments, scripts and styles dropped, block
 * elements on their own lines, entities decoded. A linear scan with indexOf, so a
 * malformed page cannot make it backtrack; nothing in the page is run.
 */
export function htmlToText(html: string): string {
    const out: string[] = [];
    let i = 0;
    while (i < html.length) {
        const lt = html.indexOf('<', i);
        out.push(html.slice(i, lt < 0 ? html.length : lt));
        if (lt < 0) break;
        if (html.startsWith('<!--', lt)) {
            const close = html.indexOf('-->', lt + 4);
            i = close < 0 ? html.length : close + 3;
            continue;
        }
        const gt = html.indexOf('>', lt + 1);
        if (gt < 0) {
            out.push(html.slice(lt));
            break;
        }
        i = gt + 1;
        const tag = /^<(\/?)([a-zA-Z][\w:-]*)/.exec(html.slice(lt, Math.min(gt + 1, lt + 64)));
        if (!tag) {
            // <!DOCTYPE>, <?xml?>, CDATA: markup, not text. A bare "<" in text stays.
            if (!/^<[!?]/.test(html.slice(lt, lt + 2))) out.push(html.slice(lt, gt + 1));
            continue;
        }
        const name = tag[2].toLowerCase();
        if (!tag[1] && HTML_SKIPPED.test(name) && html[gt - 1] !== '/') {
            // Script and style bodies are not markup ("x<y" in a script): jump to the closing tag
            const close = new RegExp(`</${name}[\\s/>]`, 'gi');
            close.lastIndex = i;
            const m = close.exec(html);
            if (!m) break;
            const end = html.indexOf('>', m.index);
            i = end < 0 ? html.length : end + 1;
            continue;
        }
        if (HTML_BLOCK.test(name)) out.push('\n');
        else if (name === 'td' || name === 'th') out.push('\t');
    }
    return decodeEntities(out.join(''))
        .split('\n')
        .map(line => line.replace(/[ \t\f\v \r]+/g, ' ').trim())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function extractHtml(buffer: Buffer, limits: ExtractLimits): Extracted {
    // Markup can be most of a page, so the whole file is decoded (it is under maxBytes) and the text cut after
    const html = decodeUtf8(buffer);
    if (html === null) return NOT_UTF8;
    return bounded(htmlToText(html), false, limits);
}

/**
 * A Jupyter notebook as the sources of its cells, in order: markdown as written, code in
 * fences. Outputs are left out (they hold base64 images and long logs), and so are
 * images embedded in markdown as data: URLs.
 */
function extractNotebook(buffer: Buffer, limits: ExtractLimits): Extracted {
    const json = decodeUtf8(buffer);
    if (json === null) return NOT_UTF8;
    let nb: any;
    try {
        nb = JSON.parse(json);
    } catch {
        return { ok: false, reason: 'failed', detail: 'The notebook is not valid JSON' };
    }
    // nbformat 4 keeps cells at the top; nbformat 3 inside worksheets
    const cells: any[] = Array.isArray(nb?.cells) ? nb.cells
        : Array.isArray(nb?.worksheets) ? nb.worksheets.flatMap((w: any) => (Array.isArray(w?.cells) ? w.cells : []))
        : [];
    if (!cells.length && !Array.isArray(nb?.cells)) return { ok: false, reason: 'failed', detail: 'The file is not a Jupyter notebook' };
    const language = String(nb?.metadata?.kernelspec?.language ?? nb?.metadata?.language_info?.name ?? '').replace(/[^\w+#-]/g, '');
    const parts: string[] = [];
    let length = 0;
    for (const cell of cells) {
        if (length > limits.maxChars) break;
        const raw = cell?.source ?? cell?.input; // nbformat 3 code cells use `input`
        let source = (Array.isArray(raw) ? raw.join('') : typeof raw === 'string' ? raw : '').replace(/\u0000/g, '');
        source = source.replace(/data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/=\s]+/g, '[embedded file]').trim();
        if (!source) continue;
        const part = cell?.cell_type === 'code' ? '```' + language + '\n' + source + '\n```' : source;
        parts.push(part);
        length += part.length + 2;
    }
    return bounded(parts.join('\n\n'), false, limits);
}

/** Runs `source` in a worker thread with a time and memory limit; the worker posts one result. */
function runWorker(source: string, workerData: Record<string, unknown>, timeoutMs: number, failed: (detail: string) => Extracted): Promise<Extracted> {
    return new Promise((resolve) => {
        let settled = false;
        let worker: Worker | undefined;
        const finish = (result: Extracted) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            void worker?.terminate();
            resolve(result);
        };
        const timer = setTimeout(() => finish(failed(`it took longer than ${timeoutMs} ms`)), timeoutMs);

        try {
            worker = new Worker(source, { eval: true, workerData, resourceLimits: { maxOldGenerationSizeMb: 384 } });
        } catch (err) {
            return finish(failed(err instanceof Error ? err.message : String(err)));
        }
        if (!worker) return;
        worker.once('message', (msg: { ok: boolean; text?: string; truncated?: boolean; error?: string }) => {
            if (!msg.ok) return finish(failed(msg.error ?? 'unknown error'));
            const text = (msg.text ?? '').replace(/\u0000/g, '');
            if (!text.trim()) return finish(EMPTY);
            finish({ ok: true, text, truncated: !!msg.truncated });
        });
        worker.once('error', (err) => finish(failed(err.message)));
        worker.once('exit', (code) => finish(failed(`the reader stopped (exit ${code})`)));
    });
}

/** A copy of the bytes: the worker gets its own, and ours stays usable. */
function copyBytes(buffer: Buffer): ArrayBuffer {
    return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

function extractPdf(buffer: Buffer, limits: ExtractLimits): Promise<Extracted> {
    const failed = (detail: string): Extracted => ({ ok: false, reason: 'failed', detail: `The PDF could not be read: ${detail}`.slice(0, 300) });
    let unpdfUrl: string;
    try {
        unpdfUrl = pathToFileURL(createRequire(__filename).resolve('unpdf')).href;
    } catch (err) {
        return Promise.resolve(failed(err instanceof Error ? err.message : String(err)));
    }
    return runWorker(PDF_WORKER, { unpdfUrl, data: copyBytes(buffer), maxPages: limits.maxPdfPages, maxChars: limits.maxChars }, limits.pdfTimeoutMs, failed);
}

function extractOffice(buffer: Buffer, { kind, label }: { kind: string; label: string }, limits: ExtractLimits): Promise<Extracted> {
    const failed = (detail: string): Extracted => ({ ok: false, reason: 'failed', detail: `The ${label} could not be read: ${detail}`.slice(0, 300) });
    return runWorker(OFFICE_WORKER, {
        kind, data: copyBytes(buffer), maxChars: limits.maxChars, maxEntries: limits.maxZipEntries, maxUnzipped: limits.maxUnzippedBytes,
    }, limits.officeTimeoutMs, failed);
}

/** Extract text from a file by its (already validated) MIME type. Never throws. */
export async function extractText(buffer: Buffer, mime: string, limits: ExtractLimits = DEFAULT_EXTRACT_LIMITS): Promise<Extracted> {
    if (buffer.length > limits.maxBytes) {
        return { ok: false, reason: 'too_large', detail: `The file is larger than ${Math.round(limits.maxBytes / 1024 / 1024)} MB` };
    }
    try {
        if (mime === 'text/html') return extractHtml(buffer, limits);
        if (mime === NOTEBOOK_MIME) return extractNotebook(buffer, limits);
        if (TEXT_MIMES.has(mime)) return decodeText(buffer, limits);
        if (mime === 'application/pdf') return await extractPdf(buffer, limits);
        const office = OFFICE.get(mime);
        if (office) return await extractOffice(buffer, office, limits);
        if (mime.startsWith('image/') && imageDescriber) {
            const description = await imageDescriber(buffer, mime);
            if (!description?.trim()) return { ok: false, reason: 'empty', detail: 'No description was produced for this image' };
            return { ok: true, text: description.slice(0, limits.maxChars), truncated: description.length > limits.maxChars };
        }
    } catch (err) {
        return { ok: false, reason: 'failed', detail: (err instanceof Error ? err.message : String(err)).slice(0, 300) };
    }
    return { ok: false, reason: 'unsupported', detail: `Text cannot be read from ${mime} files` };
}

/**
 * Split text into chunks of at most `chunkChars`, breaking at a paragraph, line or
 * sentence end where one is near. At most `maxChunks`; `truncated` says text was left over.
 */
export function chunkText(text: string, chunkChars: number, maxChunks: number): { chunks: string[]; truncated: boolean } {
    const chunks: string[] = [];
    let start = 0;
    while (start < text.length && chunks.length < maxChunks) {
        let end = Math.min(start + chunkChars, text.length);
        if (end < text.length) {
            const window = text.slice(start, end);
            // Prefer a break in the last fifth of the chunk
            const floor = Math.floor(chunkChars * 0.8);
            const cut = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf('. ') + 1);
            if (cut > floor) end = start + cut;
        }
        const chunk = text.slice(start, end).trim();
        if (chunk) chunks.push(chunk);
        start = end;
    }
    return { chunks, truncated: start < text.length };
}
