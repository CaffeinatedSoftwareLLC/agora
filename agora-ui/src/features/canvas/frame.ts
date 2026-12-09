import type { ArtifactKind } from '../../lib/api';

/**
 * The document a canvas artifact renders in. It goes into an iframe with `sandbox` and
 * no `allow-same-origin`, so it runs in an opaque origin: no cookies, no storage, no
 * access to Agora's page or API. The CSP below is the first thing in the document, so it
 * applies before any of the artifact's own markup is parsed: no network by default, only
 * inline scripts and styles and data:/blob: media. With `network` on, https: sources are
 * allowed too (for pages that load a library or font from a CDN).
 */
export function artifactCsp(network: boolean): string {
  const net = network ? ' https:' : '';
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' blob:${net}`,
    `style-src 'unsafe-inline'${net}`,
    `img-src data: blob:${net}`,
    `font-src data:${net}`,
    `media-src data: blob:${net}`,
    `connect-src ${network ? 'https:' : "'none'"}`,
    'worker-src blob:',
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');
}

const META_START = /<meta\b/gi;
const WS = /[\t\n\f\r ]/;

/**
 * Where the `<meta` tag starting at `start` ends, read the way an HTML parser reads it: a quote
 * only opens a value straight after `=`, so a stray quote in an attribute name or an unquoted
 * value does not hide what follows. Runs to the end of the text when the tag is never closed.
 */
function metaTagEnd(s: string, start: number): number {
  let i = start + 5;
  while (i < s.length) {
    while (i < s.length && (WS.test(s[i]) || s[i] === '/')) i++;
    if (i >= s.length) return i;
    if (s[i] === '>') return i + 1;
    i++; // the first character of an attribute name is always part of it, even `=`
    while (i < s.length && !WS.test(s[i]) && s[i] !== '/' && s[i] !== '>' && s[i] !== '=') i++;
    while (i < s.length && WS.test(s[i])) i++;
    if (s[i] !== '=') continue;
    i++;
    while (i < s.length && WS.test(s[i])) i++;
    const q = s[i];
    if (q === '"' || q === "'") {
      const close = s.indexOf(q, i + 1);
      if (close < 0) return s.length;
      i = close + 1;
    } else {
      while (i < s.length && !WS.test(s[i]) && s[i] !== '>') i++;
    }
  }
  return s.length;
}

/**
 * Drop every `<meta http-equiv>` from the artifact's markup: a `refresh` would navigate the
 * frame without any script (and send a request even with Network off). Any http-equiv tag
 * goes, whatever its value says (values may hide behind character references); its own CSP
 * could only have narrowed ours. A tag is judged two ways, read as a parser reads it (quotes
 * only after `=`) and as plain text up to the next `>`, and goes if either reading holds
 * `http-equiv`, so malformed quoting cannot hide one. Text without `http-equiv` is returned
 * untouched. Repeated until nothing changes, so removing one tag cannot stitch a new one
 * together. A script can still navigate its frame (docs/canvas-and-preview.md).
 */
export function stripMetaHttpEquiv(content: string): string {
  for (let prev = ''; prev !== content;) {
    prev = content;
    if (!/http-equiv/i.test(content)) break;
    let out = '';
    let at = 0;
    META_START.lastIndex = 0;
    for (let m = META_START.exec(content); m; m = META_START.exec(content)) {
      if (m.index < at) continue;
      const parsed = metaTagEnd(content, m.index);
      const gt = content.indexOf('>', m.index);
      const plain = gt < 0 ? content.length : gt + 1;
      if (!/http-equiv/i.test(content.slice(m.index, parsed)) && !/http-equiv/i.test(content.slice(m.index, plain))) continue;
      out += content.slice(at, m.index);
      at = Math.max(parsed, plain);
    }
    content = out + content.slice(at);
  }
  return content;
}

/**
 * What the provider's Search Suggestions markup may do inside its frame: inline styles, images
 * and fonts it draws itself (data:, https images, Google's font hosts); no scripts, frames,
 * forms or connections. base-uri 'none' stops the markup setting a base URL: our <base> has
 * only a target, and the first <base> WITH an href sets the base, so a later one in the
 * markup would otherwise redirect every relative link. base-uri does not affect the target.
 * The frame is also sandboxed without allow-scripts. Links still open in a new tab.
 */
export const SEARCH_FRAME_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline' https://fonts.googleapis.com",
  'img-src data: https:',
  'font-src data: https://fonts.gstatic.com',
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

export const searchSrcDoc = (html: string): string =>
  '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="' + SEARCH_FRAME_CSP + '"><meta name="referrer" content="no-referrer"><base target="_blank"></head><body style="margin:0">'
  + stripMetaHttpEquiv(html) + '</body></html>';

const escapeAttr =(s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** SVG (and rendered Mermaid) gets a page that centres it and scales it down to fit. */
const SVG_PAGE_STYLE = 'html,body{margin:0;height:100%;background:#fff}body{display:flex;align-items:flex-start;justify-content:center;padding:16px;box-sizing:border-box}svg{max-width:100%;height:auto}';

/**
 * Our doctype and meta tags come first; the artifact follows. A full HTML page still works:
 * the parser ignores its second doctype, merges its <html> attributes and keeps its <head>
 * content in the head. Its own CSP meta, if any, can only narrow ours.
 */
export function buildSrcDoc(kind: Extract<ArtifactKind, 'html' | 'svg'>, raw: string, network = false): string {
  const content = stripMetaHttpEquiv(raw);
  const head = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escapeAttr(artifactCsp(network))}">`
    + '<meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1">';
  if (kind === 'svg') return `${head}<style>${SVG_PAGE_STYLE}</style><body>${content}</body>`;
  return head + content;
}

/** HTML may run its scripts (in the opaque origin); SVG and Mermaid output never need to. */
export const sandboxFor = (kind: ArtifactKind): string => kind === 'html' ? 'allow-scripts' : '';

export const KIND_LABELS: Record<ArtifactKind, string> = { html: 'HTML', markdown: 'Markdown', mermaid: 'Mermaid', svg: 'SVG' };
const EXTENSIONS: Record<ArtifactKind, string> = { html: 'html', markdown: 'md', mermaid: 'mmd', svg: 'svg' };
const MIMES: Record<ArtifactKind, string> = { html: 'text/html', markdown: 'text/markdown', mermaid: 'text/plain', svg: 'image/svg+xml' };

/** A safe file name for downloading the source. */
export function downloadName(title: string, version: number, kind: ArtifactKind): string {
  const base = title.normalize('NFKD').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'artifact';
  return `${base}-v${version}.${EXTENSIONS[kind]}`;
}
export const downloadMime = (kind: ArtifactKind) => MIMES[kind];
