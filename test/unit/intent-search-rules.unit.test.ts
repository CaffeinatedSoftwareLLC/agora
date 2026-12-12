import { intentByRules, searchRequestQuery } from '../../src/ai/intent-routing';

const WITH_SEARCH = ['chat', 'search'] as const;
const BOT = '<@01BOTBOTBOTBOTBOTBOTBOTBO> ';

describe('keyword rule for explicit web search requests', () => {
    test.each([
        ['search for gVisor releases', 'gVisor releases'],
        ['search the web for gVisor releases', 'gVisor releases'],
        ['Search The Internet for cats', 'cats'],
        ['web search gVisor releases', 'gVisor releases'],
        ['web search for gVisor releases', 'gVisor releases'],
        ['look up the capital of France', 'the capital of France'],
        ['google best pizza dough', 'best pizza dough'],
        ['please search for X', 'X'],
        ['Can you search the web for X?', 'X?'],
        ['could you look up X', 'X'],
        ['look up when the next launch is', 'when the next launch is'],
        ['look up if the museum is open today', 'if the museum is open today'],
        ['please can you google X', 'X'],
        ['SEARCH FOR X', 'X'],
        ['search for in-memory database', 'in-memory database'],
        ['search for when the sun sets', 'when the sun sets'],
        ['search the web for from scratch pizza dough', 'from scratch pizza dough'],
        ['search for is a cat a liquid', 'is a cat a liquid'],
    ])('"%s" is a search request', (text, query) => {
        expect(searchRequestQuery(`${BOT}${text}`)).toBe(query);
        expect(intentByRules(`${BOT}${text}`, WITH_SEARCH)).toBe('search');
    });

    test.each([
        'how does search work?',
        'my search is broken',
        'look up at the sky',
        'look up in the dictionary and tell me',
        'google is down again',
        'search this thread for the deploy note',
        'search my files for the invoice',
        'search the channel for the invoice',
        'search for the deploy message in this channel',
        'can you explain what a web search is?',
        'I want to search for X',
        'search for',
        'look up',
    ])('"%s" stays chat', (text) => {
        expect(searchRequestQuery(`${BOT}${text}`)).toBeNull();
        expect(intentByRules(`${BOT}${text}`, WITH_SEARCH)).toBe('chat');
    });

    test('without a search route the rule never picks search', () => {
        expect(intentByRules(`${BOT}search for X`)).toBe('chat');
        expect(intentByRules(`${BOT}search for X`, ['chat'])).toBe('chat');
    });

    test('the audio overview rule comes first', () => {
        expect(intentByRules(`${BOT}search for a podcast`, WITH_SEARCH)).toBe('audio_overview');
    });
});
