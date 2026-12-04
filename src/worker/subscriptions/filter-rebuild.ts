/**
 * Rebuilds a subscription's filtered entries for new rules, then saves the
 * rules and the matches together.
 */
import type { SubscriptionFilterRules } from '@shared/schemas/subscriptions';
import { Effect } from 'effect';

import { SubscriptionConflict } from './errors';
import { compileFilterRules, matchesSubscriptionFilter } from './filter';
import { SubscriptionRepository } from './repository';

export const MAX_FILTER_REAPPLY_ENTRIES = 15_000;
// A complete 15,000-entry content rebuild needs at most 750 candidate reads.
// Including the snapshot, two subscription reads, and four commit statements,
// the service uses at most 757 of D1's 1,000 paid-invocation query allowance.
const FILTER_PAGE_SIZE_WITH_CONTENT = 20;
const FILTER_PAGE_SIZE_WITHOUT_CONTENT = 100;

export const makeFilterRebuild = Effect.gen(function* () {
    const repository = yield* SubscriptionRepository;

    const rebuildFilters = (
        userId: number,
        feedId: number,
        categoryId: number,
        customFeedName: string | null,
        rules: SubscriptionFilterRules,
    ) =>
        Effect.gen(function* () {
            const window = yield* repository.filterEntryWindow(userId, feedId);
            if (window.total > MAX_FILTER_REAPPLY_ENTRIES) {
                return yield* Effect.fail(
                    new SubscriptionConflict({
                        reason: 'filter_rebuild_too_large',
                    }),
                );
            }
            const throughId = window.throughId ?? 0;
            const compiled = compileFilterRules(rules);
            const includeContent = rules.excludeContent.length > 0;
            const pageSize = includeContent
                ? FILTER_PAGE_SIZE_WITH_CONTENT
                : FILTER_PAGE_SIZE_WITHOUT_CONTENT;
            const matched: number[] = [];
            let cursor = 0;
            while (cursor < throughId) {
                const candidates = yield* repository.listFilterCandidates(
                    userId,
                    feedId,
                    cursor,
                    throughId,
                    pageSize,
                    includeContent,
                );
                if (candidates.length === 0) break;
                for (const candidate of candidates) {
                    if (matchesSubscriptionFilter(candidate, compiled)) {
                        matched.push(candidate.id);
                    }
                }
                cursor = candidates.at(-1)?.id ?? throughId;
            }
            yield* repository.updateSubscriptionWithFilterRebuild(
                userId,
                feedId,
                categoryId,
                customFeedName,
                rules,
                window.filterRevision,
                throughId,
                matched,
            );
        });

    return { rebuildFilters };
});
