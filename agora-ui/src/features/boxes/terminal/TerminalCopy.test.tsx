import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { TerminalCopy } from './TerminalCopy';
import { selectHint, terminalCopyText, type CopySource } from './terminalRules';

/** A screen of `lines`, scrolled so the first is in view, with an optional selection. */
function source(lines: string[], selection = '', rows = lines.length, viewportY = 0, wrapped: number[] = []): CopySource {
  return {
    rows,
    getSelection: () => selection,
    buffer: { active: { viewportY, getLine: (y: number) => (lines[y] === undefined ? undefined : { isWrapped: wrapped.includes(y), translateToString: () => lines[y] }) } },
  };
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test('takes the selection when there is one, else the rows in view without the blank lines under them', () => {
  expect(terminalCopyText(source(['a', 'b'], 'picked'))).toEqual({ text: 'picked', what: 'selection' });
  expect(terminalCopyText(source(['$ ls', 'file.txt', '', '']))).toEqual({ text: '$ ls\nfile.txt', what: 'screen' });
  // Scrolled back: what is in view, not what is at the bottom
  expect(terminalCopyText(source(['old 1', 'old 2', 'new 1', 'new 2'], '', 2, 0))).toEqual({ text: 'old 1\nold 2', what: 'screen' });
  expect(terminalCopyText(source(['old 1', 'old 2', 'new 1', 'new 2'], '', 2, 2))).toEqual({ text: 'new 1\nnew 2', what: 'screen' });
  // A blank line between text is kept
  expect(terminalCopyText(source(['a', '', 'b'])).text).toBe('a\n\nb');
});

test('a line the terminal wrapped is copied as one line', () => {
  // A long URL over three rows, then an ordinary line
  const rows = ['Open https://example.com/login?code=', 'abcdefghijklmnopqrstuvwxyz0123456789', 'ABCDEF to sign in', 'next line'];
  expect(terminalCopyText(source(rows, '', 4, 0, [1, 2])).text)
    .toBe('Open https://example.com/login?code=abcdefghijklmnopqrstuvwxyz0123456789ABCDEF to sign in\nnext line');
  // The view starts in the middle of a wrapped line: its rows in view are still one line
  expect(terminalCopyText(source(rows, '', 3, 1, [1, 2])).text).toBe('abcdefghijklmnopqrstuvwxyz0123456789ABCDEF to sign in\nnext line');
});

test('says which key forces a selection on this platform', () => {
  expect(selectHint('MacIntel')).toContain('hold Option');
  expect(selectHint('iPhone')).toContain('hold Option');
  expect(selectHint('Win32')).toContain('hold Shift');
  expect(selectHint('Linux x86_64')).toContain('hold Shift');
});

test('the button copies the screen, then the selection, and says which', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText }, platform: 'MacIntel', userAgent: 'Macintosh' });
  const ref = createRef<CopySource | null>() as { current: CopySource | null };
  ref.current = source(['$ whoami', 'agent']);
  render(<TerminalCopy term={ref} testId="live-copy" />);
  expect(screen.getByTestId('live-copy')).toHaveTextContent('hold Option while you drag');
  fireEvent.click(screen.getByTestId('live-copy-button'));
  expect(await screen.findByText('Copied the screen.')).toBeInTheDocument();
  expect(writeText).toHaveBeenLastCalledWith('$ whoami\nagent');

  ref.current = source(['$ whoami', 'agent'], 'agent');
  fireEvent.click(screen.getByTestId('live-copy-button'));
  expect(await screen.findByText('Copied the selection.')).toBeInTheDocument();
  expect(writeText).toHaveBeenLastCalledWith('agent');
});

test('says so when the browser refuses, and when there is nothing to copy', async () => {
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) }, platform: 'Win32', userAgent: 'Windows' });
  // jsdom has no document.execCommand: the older way fails too
  const ref = { current: source(['text']) as CopySource | null };
  render(<TerminalCopy term={ref} />);
  fireEvent.click(screen.getByTestId('terminal-copy-button'));
  expect(await screen.findByText(/The browser did not allow copying/)).toBeInTheDocument();

  ref.current = source(['', '']);
  fireEvent.click(screen.getByTestId('terminal-copy-button'));
  expect(await screen.findByText('Nothing on the screen to copy.')).toBeInTheDocument();
});
