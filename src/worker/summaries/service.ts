import {
    type EntrySummary,
    EntrySummaryResponse,
} from '@shared/schemas/summaries';
import { Clock, Context, Effect, Layer } from 'effect';

import { generateSafeId } from '../auth/crypto';
import { InvariantError, RateLimited, StorageError } from '../errors';
import { parseSummaryConfig, type SummaryConfig } from './config';
import {
    SummaryContentChanged,
    SummaryContentUnavailable,
    SummaryFeatureDisabled,
    SummaryGenerationInProgress,
} from './errors';
import { makeSummaryProvider, type SummaryProvider } from './provider';
import { SummaryRepository, sameBytes } from './repository';
import { summarizeArticle } from './text';

export const SUMMARY_GENERATION_LEASE_MS = 60_000;

export interface SummaryOptions {
    readonly config: SummaryConfig;
    /** Absent when summaries are off or the AI binding is missing. */
    readonly provider?: SummaryProvider;
    /** Limits generation, which calls Workers AI, per user. */
    readonly limiter: RateLimit;
    readonly generateId?: () => Effect.Effect<number, unknown>;
}

export const summaryOptions = (env: Env) =>
    parseSummaryConfig(env).pipe(
        Effect.map(
            (config): SummaryOptions => ({
                config,
                limiter: env.AUTH_RATE_LIMITER,
                ...(config.enabled && env.AI
                    ? { provider: makeSummaryProvider(config, env.AI) }
                    : {}),
            }),
        ),
    );

const response = (summary: EntrySummary | null) =>
    EntrySummaryResponse.make({ summary });

const make = (options: SummaryOptions) =>
    Effect.gen(function* () {
        const repository = yield* SummaryRepository;
        const { config } = options;
        const nextId =
            options.generateId ??
            (() =>
                generateSafeId().pipe(
                    Effect.mapError(
                        () =>
                            new InvariantError({
                                operation: 'summaries.id.generate',
                            }),
                    ),
                ));

        /**
         * Generates the summary of the entry's current content once per
         * model and prompt. A lease in D1 keeps concurrent requests from
         * calling the model twice; the loser reports the generation as in
         * progress.
         */
        const generate = Effect.fn('summaries.generate')(function* (
            userId: number,
            entryId: number,
        ) {
            if (!config.enabled) return yield* new SummaryFeatureDisabled();
            const key = {
                model: config.model,
                promptVersion: config.promptVersion,
            };
            const entry = yield* repository.findOwnedEntry(
                userId,
                entryId,
                key,
            );
            if (entry.summary !== null) return response(entry.summary);
            const contentHash = entry.contentHash;
            if (contentHash === null) {
                return yield* new SummaryContentUnavailable();
            }

            const now = yield* Clock.currentTimeMillis;
            const lease = {
                userId,
                entryId,
                contentHash,
                leaseToken: yield* nextId(),
                ...key,
            };
            const claimed = yield* repository.claimGeneration({
                ...lease,
                now,
                expiresAt: now + SUMMARY_GENERATION_LEASE_MS,
            });
            if (!claimed) {
                const current = yield* repository.findOwnedEntry(
                    userId,
                    entryId,
                    key,
                );
                if (current.summary !== null) return response(current.summary);
                return yield* sameBytes(current.contentHash, contentHash)
                    ? new SummaryGenerationInProgress()
                    : new SummaryContentChanged();
            }

            return yield* Effect.gen(function* () {
                const html = yield* summarizeArticle(
                    options.provider,
                    {
                        title: entry.title,
                        html: entry.contentHtml,
                        url: entry.url,
                    },
                    'summaries.provider.missing',
                );
                const summary = yield* repository.saveSummary({
                    ...lease,
                    id: yield* nextId(),
                    html,
                    now: yield* Clock.currentTimeMillis,
                });
                return response(summary);
            }).pipe(
                Effect.ensuring(
                    repository.releaseGeneration(lease).pipe(Effect.ignore),
                ),
            );
        });

        return {
            /**
             * The stored summary. With summaries off, the latest one of any
             * model, so existing summaries stay readable.
             */
            get: (userId: number, entryId: number) =>
                repository
                    .findOwnedEntry(
                        userId,
                        entryId,
                        config.enabled
                            ? {
                                  model: config.model,
                                  promptVersion: config.promptVersion,
                              }
                            : undefined,
                    )
                    .pipe(Effect.map((entry) => response(entry.summary))),
            generate,
            limit: (userId: number) =>
                Effect.tryPromise({
                    try: () =>
                        options.limiter.limit({ key: `summary:${userId}` }),
                    catch: (cause) => new StorageError({ cause }),
                }).pipe(
                    Effect.flatMap((outcome) =>
                        outcome.success
                            ? Effect.void
                            : Effect.fail(new RateLimited()),
                    ),
                ),
        };
    });

export class Summaries extends Context.Service<Summaries>()(
    'larafeed/Summaries',
    { make },
) {
    /** The service with its repository; it still needs the Database. */
    static readonly layer = (options: SummaryOptions) =>
        Layer.effect(Summaries, make(options)).pipe(
            Layer.provide(SummaryRepository.layer),
        );
}

export type SummaryService = Summaries['Service'];
