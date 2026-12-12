import type { Capability } from '../ai/adapters';
import { parseDialogue } from '../ai/speech';

// Input validation for each capability's request body (the gateway applies it before any provider call).

const IMAGE_ASPECT_RATIOS = ['1:1', '1:4', '4:1', '1:8', '8:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
const IMAGE_SIZES = ['512', '1K', '2K', '4K'];
const VIDEO_ASPECT_RATIOS = ['16:9', '9:16'];
const VIDEO_DURATIONS = [4, 6, 8];
const VIDEO_RESOLUTIONS = ['720p', '1080p', '4k'];

/** Shared shape checks: a plain object with only `allowed` keys. */
function objectWith(input: any, allowed: string[]): string | null {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return 'Body must be an object';
    const extra = Object.keys(input).find(k => !allowed.includes(k));
    return extra ? `Unknown field "${extra}"` : null;
}

const isText = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const isName = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_ .-]{1,40}$/.test(v);

/** Input validation per capability; returns an error message or null. */
export const VALIDATORS: Partial<Record<Capability, (input: any) => string | null>> = {
    chat: (input) => {
        const shape = objectWith(input, ['messages', 'system', 'maxTokens']);
        if (shape) return shape;
        const { messages, system, maxTokens } = input;
        if (!Array.isArray(messages) || messages.length < 1 || messages.length > 50) return 'messages must be an array of 1–50 items';
        for (const m of messages) {
            if (!m || (m.role !== 'user' && m.role !== 'assistant')) return 'message role must be "user" or "assistant"';
            if (typeof m.content !== 'string' || m.content.length > 32000) return 'message content must be a string up to 32000 chars';
        }
        if (system !== undefined && (typeof system !== 'string' || system.length > 20000)) return 'system must be a string up to 20000 chars';
        if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 4096)) return 'maxTokens must be an integer 1–4096';
        return null;
    },
    search: (input) => {
        const shape = objectWith(input, ['query', 'maxResults']);
        if (shape) return shape;
        if (!isText(input.query, 2000)) return 'query must be a non-empty string up to 2000 chars';
        if (input.maxResults !== undefined && (!Number.isInteger(input.maxResults) || input.maxResults < 1 || input.maxResults > 20)) {
            return 'maxResults must be an integer 1–20';
        }
        return null;
    },
    image: (input) => {
        const shape = objectWith(input, ['prompt', 'aspectRatio', 'imageSize']);
        if (shape) return shape;
        if (!isText(input.prompt, 8000)) return 'prompt must be a non-empty string up to 8000 chars';
        if (input.aspectRatio !== undefined && !IMAGE_ASPECT_RATIOS.includes(input.aspectRatio)) return `aspectRatio must be one of ${IMAGE_ASPECT_RATIOS.join(', ')}`;
        if (input.imageSize !== undefined && !IMAGE_SIZES.includes(input.imageSize)) return `imageSize must be one of ${IMAGE_SIZES.join(', ')}`;
        return null;
    },
    tts: (input) => {
        const shape = objectWith(input, ['text', 'voice', 'speakers']);
        if (shape) return shape;
        if (!isText(input.text, 8000)) return 'text must be a non-empty string up to 8000 chars';
        if (input.voice !== undefined && !isName(input.voice)) return 'voice must be a voice name';
        if (input.speakers !== undefined) {
            if (input.voice !== undefined) return 'Use either voice or speakers, not both';
            if (!Array.isArray(input.speakers) || input.speakers.length < 1 || input.speakers.length > 2) return 'speakers must be an array of 1–2 items';
            for (const s of input.speakers) {
                if (!s || !isName(s.speaker) || !isName(s.voice) || Object.keys(s).length !== 2) return 'each speaker must be { speaker, voice }';
            }
            const dialogue = parseDialogue(input.text, input.speakers);
            if (!dialogue.ok) return dialogue.error;
        }
        return null;
    },
    video: (input) => {
        const shape = objectWith(input, ['prompt', 'aspectRatio', 'durationSeconds', 'resolution', 'negativePrompt', 'message', 'filename']);
        if (shape) return shape;
        if (!isText(input.prompt, 4000)) return 'prompt must be a non-empty string up to 4000 chars';
        if (input.aspectRatio !== undefined && !VIDEO_ASPECT_RATIOS.includes(input.aspectRatio)) return `aspectRatio must be one of ${VIDEO_ASPECT_RATIOS.join(', ')}`;
        if (input.durationSeconds !== undefined && !VIDEO_DURATIONS.includes(input.durationSeconds)) return `durationSeconds must be one of ${VIDEO_DURATIONS.join(', ')}`;
        if (input.resolution !== undefined && !VIDEO_RESOLUTIONS.includes(input.resolution)) return `resolution must be one of ${VIDEO_RESOLUTIONS.join(', ')}`;
        // Veo: 1080p and 4k only come as 8-second videos
        if ((input.resolution === '1080p' || input.resolution === '4k') && input.durationSeconds !== undefined && input.durationSeconds !== 8) {
            return `${input.resolution} videos must be 8 seconds long`;
        }
        if (input.negativePrompt !== undefined && (typeof input.negativePrompt !== 'string' || input.negativePrompt.length > 1000)) return 'negativePrompt must be a string up to 1000 chars';
        if (input.message !== undefined && (typeof input.message !== 'string' || input.message.length > 4000)) return 'message must be a string up to 4000 chars';
        if (input.filename !== undefined && (typeof input.filename !== 'string' || !/^[\w .-]{1,100}\.mp4$/i.test(input.filename))) return 'filename must end in .mp4 (letters, digits, spaces, dots, dashes)';
        return null;
    },
};
