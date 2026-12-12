// Class strings shared by the task board's panel, card and GitHub parts.
import type { CardSessionState } from './taskBoard';

export const BTN = 'inline-flex min-h-[44px] items-center justify-center rounded-lg border border-border px-3 text-sm text-text hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-accent';
export const BTN_PRIMARY = 'inline-flex min-h-[44px] items-center justify-center rounded-lg bg-primary px-3 text-sm font-medium text-on-primary hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-accent';
export const INPUT = 'min-h-[44px] w-full rounded-lg border border-border bg-surface px-3 py-2 text-[16px] md:text-sm text-text placeholder:text-text-muted/70 focus:outline-none';

export const DOT: Record<CardSessionState, string> = {
  working: 'bg-online motion-safe:animate-pulse', queued: 'bg-warn', idle: 'bg-online', shelved: 'bg-warn', ended: 'bg-text-dim', none: 'bg-text-dim',
};
