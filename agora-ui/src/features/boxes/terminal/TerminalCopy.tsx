import { useEffect, useRef, useState, type RefObject } from 'react';
import { selectHint, terminalCopyText, writeClipboard, type CopySource } from './terminalRules';

/**
 * Copy for a terminal page. A program in the terminal can switch mouse reporting on (Claude Code
 * does), and a plain drag then selects nothing: xterm.js selects only with Shift held, or on a Mac
 * with Option held and `macOptionClickForcesSelection` set, which both terminal pages now do. A
 * phone has no drag selection at all. So there is a button: it copies the selection, or the whole
 * screen when nothing is selected, and the line beside it says how to select.
 *
 * The clipboard is written only here, on the person's own click. Nothing the screen prints can
 * write it (no clipboard addon, so OSC 52 is ignored).
 */
export function TerminalCopy({ term, testId = 'terminal-copy' }: { term: RefObject<CopySource | null>; testId?: string }) {
  const [said, setSaid] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const copy = async () => {
    const t = term.current;
    if (!t) return;
    const { text, what } = terminalCopyText(t);
    const ok = text ? await writeClipboard(text) : false;
    setSaid(!text ? 'Nothing on the screen to copy.' : !ok ? 'The browser did not allow copying. Select the text and use your browser’s copy instead.'
      : what === 'selection' ? 'Copied the selection.' : 'Copied the screen.');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setSaid(''), 4000);
  };

  const platform = typeof navigator !== 'undefined' ? `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}` : '';
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border bg-surface px-4 py-1 text-[11px] text-text-muted" data-testid={testId}>
      <button type="button" onClick={() => void copy()} data-testid={`${testId}-button`}
        className="min-h-11 rounded border border-border bg-bg px-3 text-xs font-semibold text-text md:min-h-7">Copy</button>
      <span aria-live="polite" role="status" data-testid={`${testId}-said`}>{said}</span>
      {!said && <span>Copies the selection, or the whole screen when nothing is selected. {selectHint(platform)}</span>}
    </div>
  );
}
