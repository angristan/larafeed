import { Effect } from 'effect';

import { StorageError } from '../errors';
import type { D1 } from '../infrastructure/d1';
import { FullContentNotFound } from './errors';

/**
 * The owned-entry check on the old D1 wrapper, for images/routes.ts only.
 * The FullContent service runs the same query through Drizzle; delete this
 * once the image routes use that service.
 */
export const makeFullContentRepository = (d1: D1) => ({
    findOwnedEntry: (userId: number, entryId: number) =>
        d1
            .first<{ entryId: number; title: string; url: string | null }>({
                sql: `SELECT e.id AS entryId, e.title, e.url
                    FROM entries e
                    JOIN feed_subscriptions fs
                        ON fs.feed_id = e.feed_id AND fs.user_id = ?
                    LEFT JOIN entry_interactions ei
                        ON ei.user_id = fs.user_id AND ei.entry_id = e.id
                    WHERE e.id = ? AND ei.filtered_at IS NULL
                    LIMIT 1`,
                bindings: [userId, entryId],
            })
            .pipe(
                Effect.mapError((cause) => new StorageError({ cause })),
                Effect.flatMap((entry) =>
                    entry === null
                        ? Effect.fail(new FullContentNotFound())
                        : Effect.succeed(entry),
                ),
            ),
});

export type FullContentRepository = ReturnType<
    typeof makeFullContentRepository
>;
