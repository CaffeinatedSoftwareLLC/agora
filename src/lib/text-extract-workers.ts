/**
 * The source of the two worker threads text-extract.ts starts (one for PDFs, one for Word, Excel and
 * PowerPoint files). Each is kept as a string so it runs the same compiled and under tsx/vitest.
 */

/** Runs inside the worker thread. Kept as source so it works the same compiled and under tsx/vitest. */
export const PDF_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
    const { getDocumentProxy } = await import(workerData.unpdfUrl);
    const pdf = await getDocumentProxy(new Uint8Array(workerData.data), { verbosity: 0 });
    const total = pdf.numPages;
    const pages = Math.min(total, workerData.maxPages);
    let text = '';
    let read = 0;
    for (let i = 1; i <= pages && text.length <= workerData.maxChars; i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        text += content.items.map(it => (it.str || '') + (it.hasEOL ? '\\n' : '')).join(' ') + '\\n\\n';
        read = i;
    }
    parentPort.postMessage({ ok: true, text: text.slice(0, workerData.maxChars), truncated: read < total || text.length > workerData.maxChars });
})().catch(err => parentPort.postMessage({ ok: false, error: String((err && err.message) || err) }));
`;

/**
 * Runs inside the worker thread: reads a .docx, .xlsx or .pptx. A minimal zip reader
 * (central directory, stored and deflated entries, no zip64) that unpacks only the parts
 * it needs, each with zlib's maxOutputLength set to what is left of the budget, so a
 * zip bomb stops at the budget instead of filling memory. XML is read by one linear
 * tokenizer with namespace prefixes dropped; there is no DTD or entity expansion.
 *
 * Plain JavaScript in a String.raw: no backticks or dollar-brace in here.
 */
export const OFFICE_WORKER = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const zlib = require('node:zlib');

class Refusal extends Error {}
const refuse = (message) => { throw new Refusal(message); };

function openZip(buf, maxEntries, maxUnzipped) {
    let eocd = -1;
    for (let i = buf.length - 22, min = Math.max(0, buf.length - 65557); i >= min; i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) refuse('it is not a complete zip file (it may be cut off)');
    const count = buf.readUInt16LE(eocd + 10);
    const cdOffset = buf.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdOffset === 0xffffffff) refuse('it is a zip64 archive, which is not supported');
    if (count > maxEntries) refuse('it has more than ' + maxEntries + ' zip entries');
    const entries = new Map();
    let p = cdOffset;
    for (let n = 0; n < count; n++) {
        if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) refuse('its zip directory is damaged');
        const nameLength = buf.readUInt16LE(p + 28);
        entries.set(buf.toString('utf8', p + 46, p + 46 + nameLength), {
            flags: buf.readUInt16LE(p + 8),
            method: buf.readUInt16LE(p + 10),
            compressed: buf.readUInt32LE(p + 20),
            size: buf.readUInt32LE(p + 24),
            offset: buf.readUInt32LE(p + 42),
        });
        p += 46 + nameLength + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    }
    let budget = maxUnzipped;
    const bomb = () => refuse('it unpacks to more than ' + Math.round(maxUnzipped / 1024 / 1024) + ' MB (a zip bomb?)');
    return {
        names: () => [...entries.keys()],
        /** The entry as text, or null when there is no such entry. */
        read(name) {
            const e = entries.get(name);
            if (!e) return null;
            if (e.flags & 1) refuse('it is encrypted');
            if (e.offset + 30 > buf.length || buf.readUInt32LE(e.offset) !== 0x04034b50) refuse('its zip entry ' + name + ' is damaged');
            const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
            if (start + e.compressed > buf.length) refuse('it is cut off');
            if (e.size > budget) bomb();
            const data = buf.subarray(start, start + e.compressed);
            let out;
            if (e.method === 0) out = data;
            else if (e.method === 8) {
                try {
                    out = zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, budget) });
                } catch (err) {
                    if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError)) bomb();
                    refuse('its zip entry ' + name + ' is damaged');
                }
            } else refuse('it uses an unsupported zip compression method (' + e.method + ')');
            budget -= out.length;
            if (budget < 0) bomb();
            return out.toString('utf8');
        },
    };
}

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
function decode(s) {
    if (s.indexOf('&') < 0) return s;
    return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (all, k) => {
        if (k[0] !== '#') return Object.prototype.hasOwnProperty.call(ENTITIES, k) ? ENTITIES[k] : all;
        const n = k[1] === 'x' || k[1] === 'X' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
        return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '';
    });
}
function attrs(s) {
    const out = {};
    const re = /([^\s=\/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let m;
    while ((m = re.exec(s))) out[m[1]] = decode(m[2] !== undefined ? m[2] : m[3]);
    return out;
}
/** The relationship id attribute (r:id under whatever prefix the file uses). */
function relId(at) { for (const k in at) if (k.endsWith(':id')) return at[k]; return undefined; }

/** Calls onTag(kind, name, attributes) with kind open, close or empty, and onText(raw) for character data. */
function walk(xml, onTag, onText, out) {
    const re = /<(\/?)(?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)([^<>]*?)(\/?)>|([^<]+)/g;
    let m;
    while ((!out || !out.full) && (m = re.exec(xml))) {
        if (m[5] !== undefined) { if (onText) onText(m[5]); }
        else onTag(m[1] ? 'close' : m[4] ? 'empty' : 'open', m[2], m[3]);
    }
}

class Out {
    constructor(max) { this.parts = []; this.length = 0; this.max = max; this.full = false; }
    add(s) {
        if (this.full || !s) return;
        const room = this.max - this.length;
        if (s.length > room) { s = s.slice(0, room); this.full = true; }
        this.parts.push(s);
        this.length += s.length;
    }
    /** A cell separator: replaces a paragraph end just before it. */
    cell() {
        if (this.parts.length && this.parts[this.parts.length - 1] === '\n') { this.parts[this.parts.length - 1] = '\t'; return; }
        this.add('\t');
    }
    text() { return this.parts.join('').replace(/\n{3,}/g, '\n\n'); }
}

/** Word and PowerPoint text: runs in <t>, paragraphs, line breaks, tabs, table cells. */
function runText(xml, out) {
    let inText = false;
    let fallback = 0; // mc:Fallback repeats the content of mc:Choice (text boxes): read it once
    walk(xml, (kind, name, a) => {
        if (name === 'Fallback') { if (kind === 'open') fallback++; else if (kind === 'close') fallback = Math.max(0, fallback - 1); return; }
        if (fallback) return;
        if (name === 't') { inText = kind === 'open'; return; }
        if (kind === 'close') {
            if (name === 'p' || name === 'tr') out.add('\n');
            else if (name === 'tc') out.cell();
        } else if (kind === 'empty') {
            if (name === 'br' || name === 'cr') out.add('\n');
            else if (name === 'tab' && !a.trim()) out.add('\t'); // <w:tab w:val=.. w:pos=..> is a tab stop, not a tab
        }
    }, (s) => { if (inText && !fallback) out.add(decode(s)); }, out);
}

/** Relationships of a part, id to resolved part name. */
function rels(zip, part) {
    const dir = part.slice(0, part.lastIndexOf('/') + 1);
    const xml = zip.read(dir + '_rels/' + part.slice(dir.length) + '.rels');
    const map = {};
    if (xml) walk(xml, (kind, name, a) => {
        if (name !== 'Relationship' || kind === 'close') return;
        const at = attrs(a);
        if (at.Id && at.Target && at.TargetMode !== 'External') map[at.Id] = resolve(dir, at.Target);
    });
    return map;
}
function resolve(dir, target) {
    const parts = [];
    for (const p of (target[0] === '/' ? target.slice(1) : dir + target).split('/')) {
        if (p === '..') parts.pop(); else if (p && p !== '.') parts.push(p);
    }
    return parts.join('/');
}
function numbered(zip, re) {
    const n = (s) => Number((/(\d+)\.xml$/.exec(s) || [0, 0])[1]);
    return zip.names().filter((s) => re.test(s)).sort((a, b) => n(a) - n(b));
}

function docx(zip, out) {
    const body = zip.read('word/document.xml');
    if (body === null) refuse('it has no word/document.xml, so it is not a Word document');
    runText(body, out);
    for (const part of ['word/footnotes.xml', 'word/endnotes.xml']) {
        if (out.full) break;
        const xml = zip.read(part);
        if (xml) { out.add('\n'); runText(xml, out); }
    }
}

function pptx(zip, out) {
    const pres = zip.read('ppt/presentation.xml');
    if (pres === null) refuse('it has no ppt/presentation.xml, so it is not a PowerPoint presentation');
    const map = rels(zip, 'ppt/presentation.xml');
    let slides = [];
    walk(pres, (kind, name, a) => {
        if (name !== 'sldId' || kind === 'close') return;
        const part = map[relId(attrs(a))];
        if (part) slides.push(part);
    });
    if (!slides.length) slides = numbered(zip, /^ppt\/slides\/slide\d+\.xml$/);
    for (let i = 0; i < slides.length && !out.full; i++) {
        out.add((i ? '\n' : '') + '--- Slide ' + (i + 1) + ' ---\n');
        const xml = zip.read(slides[i]);
        if (xml) runText(xml, out);
    }
}

function sharedStrings(xml) {
    const list = [];
    let current = null, inText = false, phonetic = false;
    walk(xml, (kind, name) => {
        if (name === 'si') {
            if (kind === 'open') current = '';
            else if (kind === 'close') { list.push(current || ''); current = null; }
            else list.push('');
        } else if (name === 'rPh') phonetic = kind === 'open';
        else if (name === 't') inText = kind === 'open';
    }, (s) => { if (inText && !phonetic && current !== null) current += decode(s); });
    return list;
}

function cellValue(cell, shared) {
    const v = decode(cell.v).trim();
    let text;
    switch (cell.type) {
        case 's': { const i = Number(v); text = Number.isInteger(i) && shared[i] !== undefined ? shared[i] : ''; break; }
        case 'inlineStr': text = decode(cell.inline); break;
        case 'b': text = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : v; break;
        case 'n': {
            // Stored as binary floats (19445.310000000001); Excel shows 15 significant digits
            const n = Number(v);
            text = v !== '' && Number.isFinite(n) ? String(Number(n.toPrecision(15))) : v;
            break;
        }
        default: text = v; // formula strings, errors, dates
    }
    return text.replace(/\s+/g, ' ').trim();
}

/** One line per row, cells separated by tabs, empty cells left out. */
function sheetRows(xml, shared, out) {
    let row = null, cell = null, inValue = false, inText = false;
    walk(xml, (kind, name, a) => {
        if (name === 'row') {
            if (kind === 'open') row = [];
            else if (kind === 'close' && row) { if (row.length) out.add(row.join('\t') + '\n'); row = null; }
        } else if (name === 'c') {
            if (kind === 'open') { const t = /(?:^|\s)t\s*=\s*["']([^"']*)/.exec(a); cell = { type: t ? t[1] : 'n', v: '', inline: '' }; }
            else if (kind === 'close' && cell) { const v = cellValue(cell, shared); if (v && row) row.push(v); cell = null; }
        } else if (name === 'v') inValue = kind === 'open';
        else if (name === 't') inText = kind === 'open';
    }, (s) => { if (!cell) return; if (inValue) cell.v += s; else if (inText) cell.inline += s; }, out);
}

function xlsx(zip, out) {
    const book = zip.read('xl/workbook.xml');
    if (book === null) refuse('it has no xl/workbook.xml, so it is not an Excel workbook');
    const map = rels(zip, 'xl/workbook.xml');
    const sheets = [];
    walk(book, (kind, name, a) => {
        if (name !== 'sheet' || kind === 'close') return;
        const at = attrs(a);
        sheets.push({ name: at.name || 'Sheet ' + (sheets.length + 1), part: map[relId(at)] });
    });
    if (!sheets.length) numbered(zip, /^xl\/worksheets\/sheet\d+\.xml$/).forEach((part, i) => sheets.push({ name: 'Sheet ' + (i + 1), part }));
    out.add('Sheets: ' + sheets.map((s) => s.name).join(', ') + '\n');
    const sst = zip.read('xl/sharedStrings.xml');
    const shared = sst ? sharedStrings(sst) : [];
    for (const sheet of sheets) {
        if (out.full) break;
        out.add('\nSheet: ' + sheet.name + '\n');
        const xml = sheet.part ? zip.read(sheet.part) : null; // a chart sheet has no cells
        if (xml) sheetRows(xml, shared, out);
    }
}

try {
    const buf = Buffer.from(workerData.data);
    const zip = openZip(buf, workerData.maxEntries, workerData.maxUnzipped);
    const out = new Out(workerData.maxChars);
    ({ docx, xlsx, pptx })[workerData.kind](zip, out);
    parentPort.postMessage({ ok: true, text: out.text(), truncated: out.full });
} catch (err) {
    parentPort.postMessage({ ok: false, error: err instanceof Refusal ? err.message : 'it is damaged (' + String((err && err.message) || err) + ')' });
}
`;
