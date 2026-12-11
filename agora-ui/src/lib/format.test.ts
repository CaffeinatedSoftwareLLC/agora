import { describe, expect, it } from 'vitest';
import { formatDate, formatFileSize } from './format';

describe('formatFileSize', () => {
  it('uses B, KB and MB', () => {
    expect(formatFileSize(0)).toBe('0 B');
    expect(formatFileSize(1023)).toBe('1023 B');
    expect(formatFileSize(1536)).toBe('1.5 KB');
    expect(formatFileSize(5 * 1024 * 1024)).toBe('5.0 MB');
  });
});

describe('formatDate', () => {
  it('says Never without a value', () => {
    expect(formatDate(null)).toBe('Never');
  });
  it('formats a date', () => {
    expect(formatDate('2026-12-03T12:00:00Z')).toBe(new Date('2026-12-03T12:00:00Z').toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }));
  });
});
