import { decide, type DecideFailure } from './decide';
import { intentQuestion, type AssistantIntent } from './decision-questions';
import { isAudioOverviewRequest, stripMentions } from './audio-overview';
import type { Queryable } from './routing';

/**
 * Which handler takes an explicit `@assistant` request (docs/planning/jev-wbs.md, A.1).
 *
 * With routing switched on and a decision model configured, the model classifies
 * the request. Otherwise, or if the model fails, the rules that predate it decide:
 * the audio overview keywords, then (only when the server has a search route) an
 * explicit search request at the start of the message, else chat. The model only picks among handlers the
 * caller says are available; it never picks a provider or a model.
 */

/** The request is cut to this many characters before it is shown to the model. */
const MAX_REQUEST_CHARS = 2000;

interface IntentDecision {
    intent: AssistantIntent;
    /** `model`: the decision model chose. `rules`: the keyword rules chose. */
    source: 'model' | 'rules';
    confidence?: number;
    /** Why the rules decided, when routing was attempted and did not produce a usable answer. */
    fallback?: DecideFailure | 'low_confidence' | 'single_handler';
}

// "please" / "can you" in front of the request
const SEARCH_LEAD = /^(?:(?:please|pls|can you|could you|would you|will you)[\s,]+)*/i;
// The trigger words, which must open the message. Group 1 is set for "look up", group 2 for "google";
// "search for", "search the web for" and "web search" are explicit and need no exclusions.
const SEARCH_TRIGGER = /^(?:search\s+(?:(?:the\s+)?(?:web|internet)\s+|online\s+)?for|(?:web|internet|online)\s+search(?:\s+for)?|(look\s+up)|(google))[:,]?\s+(?=\S)/i;
// "look up at the sky": only "look up" is ambiguous with these small words ("look up when X opens" is a request)
const LOOK_UP_NOT_A_REQUEST = /^(?:at|to|toward|towards|from|in|into|and|up|over|through)\b/i;
// "google is down": only "google" is ambiguous with these verbs
const GOOGLE_NOT_A_REQUEST = /^(?:is|was|are|were|has|have|had|does|did|do|will|would|can|could|should|isn't|wasn't|doesn't|didn't|won't|can't)\b/i;
// Agora has its own message and file search: a request to search inside Agora stays chat
const SEARCH_INSIDE_AGORA = /\b(?:(?:in|within|across|through|from)\s+(?:this|the|our|my|all)\s+(?:thread|channel|server|chat|conversation|messages|files)|(?:this|the|our|my)\s+(?:thread|channel|server)\b)|^(?:my|our)\s+(?:files?|messages?)\b/i;

/**
 * An explicit web search request at the start of the message: "search for X",
 * "search the web for X", "web search X", "look up X", "google X", with an optional
 * "please" / "can you" in front. Returns the query with the trigger words cut, or
 * null when the message is not such a request.
 */
export function searchRequestQuery(content: string): string | null {
    const text = stripMentions(content).replace(/\s+/g, ' ').trim();
    const afterLead = text.slice(SEARCH_LEAD.exec(text)![0].length);
    const trigger = SEARCH_TRIGGER.exec(afterLead);
    if (!trigger) return null;
    const query = afterLead.slice(trigger[0].length).trim();
    if (!query) return null;
    if (trigger[1] && LOOK_UP_NOT_A_REQUEST.test(query)) return null;
    if (trigger[2] && GOOGLE_NOT_A_REQUEST.test(query)) return null;
    // An explicit "web" / "online" request is not about Agora's own content
    const web = /^(?:search\s+(?:the\s+)?(?:web|internet|online)|(?:web|internet|online)\s+search)/i.test(afterLead);
    if (!web && SEARCH_INSIDE_AGORA.test(query)) return null;
    return query;
}

/**
 * The rules used before a decision model existed, and whenever one is not available.
 * Search is only a choice when `available` lists it: without a search route the rules never pick it.
 */
export function intentByRules(content: string, available: readonly AssistantIntent[] = []): AssistantIntent {
    if (isAudioOverviewRequest(content)) return 'audio_overview';
    return available.includes('search') && searchRequestQuery(content) !== null ? 'search' : 'chat';
}

export async function classifyIntent(db: Queryable, req: {
    serverId: string;
    content: string;
    /** Handlers that can run right now. `chat` is always one of them. */
    available: readonly AssistantIntent[];
    channelId?: string;
    userId?: string;
}): Promise<IntentDecision> {
    const rules = (fallback?: IntentDecision['fallback']): IntentDecision =>
        ({ intent: intentByRules(req.content, req.available), source: 'rules', ...(fallback ? { fallback } : {}) });

    // Nothing to choose between: no call
    const offered = req.available.includes('chat') ? req.available : ['chat' as const, ...req.available];
    if (offered.length < 2) return rules('single_handler');

    const request = stripMentions(req.content).replace(/\s+/g, ' ').trim().slice(0, MAX_REQUEST_CHARS);
    const outcome = await decide(db, {
        serverId: req.serverId,
        use: 'routing',
        state: { request },
        questions: { intent: intentQuestion(offered) },
        channelId: req.channelId,
        userId: req.userId,
    });
    if (outcome.status !== 'ok') return rules(outcome.status === 'disabled' ? undefined : outcome.status);

    const answer = outcome.answers.intent;
    // validateDecideResult guarantees a choice that was offered
    if (answer.type !== 'choice') return rules('invalid_response');

    if (answer.confidence < outcome.settings.routingMinConfidence) {
        // Not trusted: the keyword rules decide the one thing they can (an explicit search request), else chat
        const byRules = req.available.includes('search') && searchRequestQuery(req.content) !== null;
        return { intent: byRules ? 'search' : 'chat', source: byRules ? 'rules' : 'model', confidence: answer.confidence, fallback: 'low_confidence' };
    }
    // The person asked for a search in the words the assistant itself teaches ("search for …"):
    // that wins over a model that chose chat, or the chat reply would tell them to do what they just did.
    if (answer.choice === 'chat' && req.available.includes('search') && searchRequestQuery(req.content) !== null) {
        return { intent: 'search', source: 'rules', confidence: answer.confidence };
    }
    return { intent: answer.choice as AssistantIntent, source: 'model', confidence: answer.confidence };
}
