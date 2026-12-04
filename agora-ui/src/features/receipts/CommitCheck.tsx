import { useRef, useState } from 'react';
import { Button } from '../../components/ui/Button';
import type { HostCheck } from '../../lib/contracts/receipts';
import type { ViewerAuthority } from '../agents/viewerAuthority';
import { useReceiptStore } from './receiptStore';
import { commitCheckErrorText, hostCheckText } from './receiptText';

/**
 * One reported commit of a claim, and what an agent host said about it (U5, docs/receipts.md).
 * The owner and directors can ask a host to look; everyone sees the answer. The answer never
 * changes the grade, and the line says what it does not prove.
 */
export function CommitCheck({ channelId, receiptId, sha, check, authority }: {
  channelId: string; receiptId: string; sha: string; check: HostCheck | undefined; authority: ViewerAuthority;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const mayAsk = authority === 'owner' || authority === 'director' || authority === 'unknown';
  const waiting = check?.status === 'queued';

  const ask = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try { await useReceiptStore.getState().checkCommit(channelId, receiptId, sha); }
    catch (err) { setError(commitCheckErrorText(err)); }
    finally { sending.current = false; setBusy(false); }
  };

  return (
    <div className="space-y-1" data-testid="commit-check">
      {check && (
        <p role={waiting ? 'status' : undefined}
          className={`break-words text-[12px] ${check.status === 'found' ? 'text-text' : check.status === 'not_found' ? 'text-warn' : 'text-text-muted'}`}>
          {hostCheckText(check)}
        </p>
      )}
      {mayAsk && !waiting && (
        <Button variant="secondary" disabled={busy} loading={busy} onClick={() => void ask()}
          aria-label={`${check ? 'Check again' : 'Check on a host'}: commit ${sha.slice(0, 7)}`}>
          {check ? 'Check again' : 'Check on a host'}
        </Button>
      )}
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
    </div>
  );
}
