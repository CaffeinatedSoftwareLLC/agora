import type { FastifyInstance } from 'fastify';
import { requireInstanceAdmin } from '../auth/middleware';
import { generateUlid } from '../utils/ulid';
import { keepsWholeId, listModelPrices, MODEL_PRICE_COLUMNS, modelPriceRow, normalizeModel, priceProvider, STORED_MODEL } from '../lib/model-prices';

/**
 * The price table per model (docs/model-prices.md): read, add or correct a row, remove a row.
 * Instance admins only. Prices are micro-USD per one million tokens, whole numbers, as on
 * capability routes and model agents.
 */

const idParams = { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' } } };
// Up to $1,000,000 per million tokens: far above any real price, far below what a BIGINT sum can hold
const price = { type: 'integer', minimum: 0, maximum: 1_000_000_000_000 };
const nullablePrice = { type: ['integer', 'null'], minimum: 0, maximum: 1_000_000_000_000 };
const guard = [requireInstanceAdmin];

export async function modelPriceRoutes(app: FastifyInstance) {
    // GET /admin/model-prices → { prices: [...] }
    app.get('/admin/model-prices', { preHandler: guard }, async request => ({ prices: await listModelPrices(request.dbClient!) }));

    // PUT /admin/model-prices { provider, model, prices..., note?, sourceUrl?, checkedOn? } → { price }
    // Adds the row for (provider, model) or replaces it. The row is the owner's from then on:
    // a later release's new list prices leave it alone.
    app.put('/admin/model-prices', {
        preHandler: guard,
        schema: {
            body: {
                type: 'object',
                additionalProperties: false,
                required: ['provider', 'model', 'inputPriceMicrosPerMtok', 'outputPriceMicrosPerMtok'],
                properties: {
                    provider: { type: 'string', minLength: 1, maxLength: 32 },
                    model: { type: 'string', minLength: 1, maxLength: 128 },
                    inputPriceMicrosPerMtok: price,
                    outputPriceMicrosPerMtok: price,
                    cachedInputPriceMicrosPerMtok: nullablePrice,
                    cacheWritePriceMicrosPerMtok: nullablePrice,
                    note: { type: ['string', 'null'], maxLength: 500 },
                    sourceUrl: { type: ['string', 'null'], maxLength: 500 },
                    checkedOn: { type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
                },
            },
        },
    }, async (request, reply) => {
        const b = request.body as {
            provider: string; model: string; inputPriceMicrosPerMtok: number; outputPriceMicrosPerMtok: number;
            cachedInputPriceMicrosPerMtok?: number | null; cacheWritePriceMicrosPerMtok?: number | null;
            note?: string | null; sourceUrl?: string | null; checkedOn?: string | null;
        };
        const provider = priceProvider(b.provider);
        if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(provider)) return reply.status(400).send({ error: 'invalid_provider' });
        // The model ID as the table matches it: lower case, no "models/" or "<provider>/" prefix
        const id = normalizeModel(b.model);
        if (!id) return reply.status(400).send({ error: 'invalid_model' });
        // OpenRouter's IDs name the upstream first (qwen/qwen3-coder): its rows hold the whole ID
        const whole = keepsWholeId(provider);
        if (!whole && id.provider && priceProvider(id.provider) !== provider) return reply.status(400).send({ error: 'model_names_another_provider' });
        const stored = whole ? id.whole : id.model;
        // What the table's own CHECK accepts: a lookup ID may carry a harness's "[1m]", a row never does
        if (!STORED_MODEL.test(stored)) return reply.status(400).send({ error: 'invalid_model' });
        let sourceUrl: string | null = null;
        if (b.sourceUrl?.trim()) {
            // Shown as a link in Settings: an https page and nothing else
            try {
                const url = new URL(b.sourceUrl.trim());
                if (url.protocol !== 'https:' || url.username || url.password) throw new Error('not https');
                sourceUrl = url.href;
                // The parser may lengthen an address (percent-encoding): the column takes 500 characters
                if (sourceUrl.length > 500) throw new Error('too long');
            } catch { return reply.status(400).send({ error: 'invalid_source_url' }); }
        }
        // A real day of the calendar: 2026-02-30 parses in JavaScript (as March 2) and is refused here
        if (b.checkedOn) {
            const day = new Date(`${b.checkedOn}T00:00:00Z`);
            if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== b.checkedOn) return reply.status(400).send({ error: 'invalid_date' });
        }

        const res = await request.dbClient!.query(
            `INSERT INTO model_prices (id, provider, model, input_price_micros_per_mtok, output_price_micros_per_mtok,
                                       cached_input_price_micros_per_mtok, cache_write_price_micros_per_mtok, note, source_url, checked_on, origin, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'owner', $11)
             ON CONFLICT (provider, model) DO UPDATE SET
                 input_price_micros_per_mtok = EXCLUDED.input_price_micros_per_mtok,
                 output_price_micros_per_mtok = EXCLUDED.output_price_micros_per_mtok,
                 cached_input_price_micros_per_mtok = EXCLUDED.cached_input_price_micros_per_mtok,
                 cache_write_price_micros_per_mtok = EXCLUDED.cache_write_price_micros_per_mtok,
                 note = EXCLUDED.note, source_url = EXCLUDED.source_url, checked_on = EXCLUDED.checked_on,
                 origin = 'owner', updated_by = EXCLUDED.updated_by, updated_at = now()
             RETURNING ${MODEL_PRICE_COLUMNS}`,
            [generateUlid(), provider, stored, b.inputPriceMicrosPerMtok, b.outputPriceMicrosPerMtok,
             b.cachedInputPriceMicrosPerMtok ?? null, b.cacheWritePriceMicrosPerMtok ?? null,
             b.note?.trim() || null, sourceUrl, b.checkedOn ?? null, request.userId]
        );
        request.log.info({ provider, model: stored }, 'model price set');
        return { price: modelPriceRow(res.rows[0]) };
    });

    // DELETE /admin/model-prices/:id → { deleted: true }. Runs of that model then have no price.
    app.delete('/admin/model-prices/:id', { preHandler: guard, schema: { params: idParams } }, async (request, reply) => {
        const res = await request.dbClient!.query('DELETE FROM model_prices WHERE id = $1 RETURNING provider, model', [(request.params as { id: string }).id]);
        if (!res.rows.length) return reply.status(404).send({ error: 'price_not_found' });
        request.log.info({ provider: res.rows[0].provider, model: res.rows[0].model }, 'model price removed');
        return { deleted: true };
    });
}
