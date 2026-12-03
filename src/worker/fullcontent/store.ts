import { Effect, Option, Schema } from 'effect';

import { StorageError } from '../errors';

export const FULL_CONTENT_TTL_SECONDS = 60 * 24 * 60 * 60;

const StoredSummary = Schema.Struct({
    html: Schema.String,
    model: Schema.String,
    promptVersion: Schema.String,
    generatedAt: Schema.Int,
});

export const StoredFullContent = Schema.Struct({
    version: Schema.Literals([1]),
    entryId: Schema.Int,
    sourceUrl: Schema.String,
    fetchedAt: Schema.Int,
    html: Schema.String,
    summary: Schema.NullOr(StoredSummary),
});
export type StoredFullContent = typeof StoredFullContent.Type;

const storeKey = (entryId: number): string => `entry:${entryId}:full:v1`;
const decodeStored = Schema.decodeUnknownOption(StoredFullContent);
const encodeStored = Schema.encodeUnknownSync(StoredFullContent);

/** Fetched articles in KV, shared by every user subscribed to the feed. */
export const makeKvFullContentStore = (kv: KVNamespace) => ({
    load: (
        entryId: number,
    ): Effect.Effect<StoredFullContent | null, StorageError> =>
        Effect.tryPromise({
            try: () => kv.get(storeKey(entryId), 'json'),
            catch: (cause) => new StorageError({ cause }),
        }).pipe(
            // A corrupt or outdated record is a cache miss, so the next
            // fetch replaces it.
            Effect.map((value) =>
                value === null ? null : Option.getOrNull(decodeStored(value)),
            ),
        ),
    save: (record: StoredFullContent): Effect.Effect<void, StorageError> =>
        Effect.tryPromise({
            try: () =>
                kv.put(
                    storeKey(record.entryId),
                    JSON.stringify(encodeStored(record)),
                    {
                        expirationTtl: FULL_CONTENT_TTL_SECONDS,
                    },
                ),
            catch: (cause) => new StorageError({ cause }),
        }),
});

export type FullContentStore = ReturnType<typeof makeKvFullContentStore>;
