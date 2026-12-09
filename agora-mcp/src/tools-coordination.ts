import { z } from 'zod';
import type { HandoffOffer } from './api.js';
import { oneLine } from './envelope.js';
import { type ToolContext, channelParam, textResult, threadParam } from './tool-context.js';

/** File reservations and ownership handoffs. */
export function registerCoordinationTools(ctx: ToolContext) {
    const { server, api, resolveChannel } = ctx;
    const reservationChannel = { channel: channelParam };
    const reservationId = z.string().length(26).describe('Reservation ID');
    const reservationTtl = z.number().int().min(1).max(3600).optional().describe('Seconds, default 900, maximum 3600');
    const reservationText = (value: unknown) => textResult(JSON.stringify(value, null, 2));
    server.tool('file_reserve',
        'Advisory reservation for your live session in this channel. Use repository-relative exact paths or directory prefixes ending in /. Case and separators are normalized. No globs or edit enforcement. A conflict names the holding session; wait or ask a director to release it.',
        { ...reservationChannel, paths: z.array(z.string().min(1).max(4096)).min(1).max(100), ttl_seconds: reservationTtl,
            reason: z.string().max(200).optional(), thread: threadParam },
        async ({ channel, paths, ttl_seconds, reason, thread }) => {
            const ch = await resolveChannel(channel);
            return reservationText(await api.fileReservation(ch.id, { action: 'reserve', paths, ttlSeconds: ttl_seconds, reason, threadId: thread }));
        });
    server.tool('file_renew', 'Renew an unexpired reservation held by your live session in this channel.',
        { ...reservationChannel, reservation_id: reservationId, ttl_seconds: reservationTtl },
        async ({ channel, reservation_id, ttl_seconds }) => {
            const ch = await resolveChannel(channel);
            return reservationText(await api.fileReservation(ch.id, { action: 'renew', reservationId: reservation_id, ttlSeconds: ttl_seconds }));
        });
    server.tool('file_release', 'Release one reservation, or all held by your live session here if no ID is given. force=true with an ID requires owner/director authority in the holder channel and notifies the holder.',
        { ...reservationChannel, reservation_id: reservationId.optional(), force: z.boolean().optional() },
        async ({ channel, reservation_id, force }) => {
            const ch = await resolveChannel(channel);
            return reservationText(await api.fileReservation(ch.id, { action: 'release', reservationId: reservation_id, force }));
        });
    server.tool('file_reservations', 'List active advisory reservations for your live session workspace, limited to channels you can access.',
        reservationChannel, async ({ channel }) => {
            const ch = await resolveChannel(channel);
            return reservationText(await api.fileReservations(ch.id));
        });

    // ─── Ownership handoffs (#84) ───
    // YIELD passes the turn; a handoff passes the task. The recipient must accept.
    const offerIdParam = z.string().length(26).describe('Offer ID (from the HANDOFF card or handoff_offer)');
    const handoffThread = z.string().length(26).describe('Thread parent message ID');
    const formatOffer = (o: HandoffOffer) => [
        `Offer ${o.id} [${o.status}] ${oneLine(o.from)} → ${oneLine(o.to)} in thread ${o.threadId}`,
        o.branch && o.headSha ? `Code: ${oneLine(o.branch)} @ ${o.headSha}${o.senderRunning ? " (last committed head; the sender's turn in progress is not in it)" : ''}` : 'Code: no committed branch yet',
        `Reservations: ${o.paths.length ? o.paths.map(oneLine).join(', ') : 'none'}`,
        o.status === 'pending' ? `Expires ${o.expiresAt}` : o.reason ? `Reason: ${oneLine(o.reason)}` : '',
    ].filter(Boolean).join('\n');
    server.tool('handoff_offer',
        "Offer ownership of a thread's task to another live agent in this channel. Agora pins your last committed branch@sha (the commit made at the end of your last finished turn; edits from a turn in progress are not in it) and your active file reservations, posts a HANDOFF card in the thread and wakes the recipient. Nothing moves until it accepts. Offers expire (default 30 minutes).",
        { channel: channelParam, thread: handoffThread,
            to: z.string().min(1).max(64).describe('Recipient agent name (username or profile)'),
            summary: z.string().min(1).max(2000).describe('State of the work: what is done, what is left, how to verify'),
            expires_in_seconds: z.number().int().min(60).max(86400).optional().describe('Seconds until the offer expires, default 1800') },
        async ({ channel, thread, to, summary, expires_in_seconds }) => {
            const ch = await resolveChannel(channel);
            const { offer } = await api.handoffOffer(ch.id, { threadId: thread, to, summary, ttlSeconds: expires_in_seconds });
            return textResult(`${formatOffer(offer)}\nWaiting for ${oneLine(offer.to)} to accept; you still own the work until then.`);
        });
    server.tool('handoff_accept',
        "Accept a handoff offer addressed to you: you become the thread's task owner and the sender's reservations move to your session (fresh 15-minute TTL). Safe to repeat. Then bring the code into your own worktree: inspect with git diff HEAD...<sha>; apply through a patch file in your temp folder, never a pipe (Windows PowerShell corrupts piped patches): git diff --binary <base> <sha> --output <file> (base: git merge-base HEAD <sha>), then git apply <file>, then delete the file. Never write to the sender's worktree, reset, or switch branches.",
        { channel: channelParam, offer_id: offerIdParam },
        async ({ channel, offer_id }) => {
            const ch = await resolveChannel(channel);
            const r = await api.handoffAnswer(ch.id, offer_id, { action: 'accept' });
            const moved = r.transferred?.length ? `Moved ${r.transferred.length} reservation(s) to you.` : 'No reservations moved.';
            const skipped = r.skipped?.length ? ` ${r.skipped.length} had lapsed or changed holder and stayed put.` : '';
            return textResult(`${formatOffer(r.offer)}\n${r.alreadyAccepted ? 'Already accepted; you own this.' : `You now own this. ${moved}${skipped}`}`);
        });
    server.tool('handoff_decline', 'Decline a handoff offer addressed to you. The sender keeps the work and is told why.',
        { channel: channelParam, offer_id: offerIdParam,
            reason: z.string().max(500).optional().describe('Why, in a sentence') },
        async ({ channel, offer_id, reason }) => {
            const ch = await resolveChannel(channel);
            const r = await api.handoffAnswer(ch.id, offer_id, { action: 'decline', reason });
            return textResult(formatOffer(r.offer));
        });
    server.tool('handoff_cancel', 'Withdraw a pending handoff offer you made (the owner and directors can cancel any).',
        { channel: channelParam, offer_id: offerIdParam },
        async ({ channel, offer_id }) => {
            const ch = await resolveChannel(channel);
            const r = await api.handoffAnswer(ch.id, offer_id, { action: 'cancel' });
            return textResult(formatOffer(r.offer));
        });
}
