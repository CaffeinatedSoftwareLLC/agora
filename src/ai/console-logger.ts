import type { FastifyBaseLogger } from 'fastify';

/**
 * Fallback logger for handlers started without a Fastify logger (e.g. tests with `logger: false`).
 * Warnings and errors go to the console under `[prefix]`; fatal ones under `[prefix FATAL]`.
 */
export function consoleLogger(prefix: string): FastifyBaseLogger {
    const logger = {
        info: () => {}, debug: () => {}, trace: () => {}, silent: () => {},
        error: (...args: unknown[]) => console.error(`[${prefix}]`, ...args),
        warn: (...args: unknown[]) => console.warn(`[${prefix}]`, ...args),
        fatal: (...args: unknown[]) => console.error(`[${prefix} FATAL]`, ...args),
        child: () => logger,
        level: 'error',
    } as unknown as FastifyBaseLogger;
    return logger;
}
