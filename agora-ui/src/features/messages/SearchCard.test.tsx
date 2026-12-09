import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Message } from '../../stores/messageStore';
import { SearchCard } from './SearchCard';
import { SEARCH_FRAME_CSP, searchSrcDoc } from '../canvas/frame';

const card = (suggestionsHtml: string) => ({
  id: 's1', channelId: 'ch', authorId: 'b', authorUsername: 'bot', createdAt: '2026-11-05T10:00:00Z',
  content: 'Answer', systemData: { query: 'q', suggestionsHtml },
}) as unknown as Message;

describe('search suggestions frame', () => {
  it('carries a content policy and no author-supplied http-equiv', () => {
    const html = '<style>.c{color:red}</style><a class="c" href="https://www.google.com/search?q=x">x</a>'
      + '<meta a=x" http-equiv=refresh content=0;url=https://evil.example/>';
    const { container } = render(<MemoryRouter><SearchCard message={card(html)} /></MemoryRouter>);
    const frame = container.querySelector('iframe')!;
    const doc = frame.getAttribute('srcdoc')!;
    expect(frame.getAttribute('sandbox')).toBe('allow-popups allow-popups-to-escape-sandbox');
    expect(doc).toContain('Content-Security-Policy');
    expect(doc).toContain(SEARCH_FRAME_CSP);
    expect(doc).toContain('<base target="_blank">');
    expect(doc.match(/http-equiv/gi)).toHaveLength(1); // only ours
    expect(doc).not.toContain('refresh');
    expect(doc).toContain('<a class="c" href="https://www.google.com/search?q=x">x</a>');
  });
  it('allows styles and images but no scripts, frames, forms or connections', () => {
    expect(SEARCH_FRAME_CSP).toContain("default-src 'none'");
    expect(SEARCH_FRAME_CSP).toContain("style-src 'unsafe-inline'");
    expect(SEARCH_FRAME_CSP).toContain('img-src data: https:');
    expect(SEARCH_FRAME_CSP).not.toMatch(/script-src|connect-src|frame-src/);
    expect(SEARCH_FRAME_CSP).toContain("form-action 'none'");
    // Our <base> has no href, so without this a <base href> in the markup would set the base URL
    expect(SEARCH_FRAME_CSP).toContain("base-uri 'none'");
    expect(searchSrcDoc('<p>x</p>').startsWith('<!doctype html><html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
  });
});
