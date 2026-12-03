import { env } from 'cloudflare:workers';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { Database } from '../db/database';
import { d1 } from '../test/d1';
import { FaviconJobs } from './job-repository';
import { FAVICON_REFRESH_JOB_KIND, FAVICON_REFRESH_TOPIC } from './job-types';

const jobService = await Effect.runPromise(
    FaviconJobs.make.pipe(Effect.provide(Database.layer(env.DB))),
);
type Promised<S> = {
    readonly [K in keyof S]: S[K] extends (
        ...args: infer Args
    ) => Effect.Effect<infer A, infer _E>
        ? (...args: Args) => Promise<A>
        : never;
};
/** The service with each operation run to a Promise. */
const repository = Object.fromEntries(
    Object.entries(jobService).map(([name, operation]) => [
        name,
        (...args: unknown[]) =>
            Effect.runPromise(
                (operation as (...args: unknown[]) => Effect.Effect<unknown>)(
                    ...args,
                ),
            ),
    ]),
) as unknown as Promised<typeof jobService>;

const insertSubscribedFeed = async (
    seed: number,
    now: number,
): Promise<number> => {
    const userId = seed;
    const feedId = seed + 1;
    const categoryId = seed + 2;
    await Effect.runPromise(
        d1.batch([
            {
                sql: `INSERT INTO users (
                        id, webauthn_user_handle, username, email,
                        display_name, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, 'Queue owner', ?, ?)`,
                bindings: [
                    userId,
                    new Uint8Array(32).fill(seed % 255),
                    `favicon-job-${seed}`,
                    `favicon-job-${seed}@example.test`,
                    now,
                    now,
                ],
            },
            {
                sql: `INSERT INTO feeds (
                        id, name, feed_url, site_url, favicon_url,
                        next_refresh_at, created_at, updated_at
                    ) VALUES (?, 'Queued favicon', ?, ?, ?, ?, ?, ?)`,
                bindings: [
                    feedId,
                    `https://feed-${seed}.example.test/rss.xml`,
                    `https://feed-${seed}.example.test/`,
                    `https://feed-${seed}.example.test/favicon.ico`,
                    now,
                    now,
                    now,
                ],
            },
            {
                sql: `INSERT INTO subscription_categories (
                        id, user_id, name, created_at, updated_at
                    ) VALUES (?, ?, 'Queued', ?, ?)`,
                bindings: [categoryId, userId, now, now],
            },
            {
                sql: `INSERT INTO feed_subscriptions (
                        user_id, feed_id, category_id, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?)`,
                bindings: [userId, feedId, categoryId, now, now],
            },
        ]),
    );
    return feedId;
};

const first = <T>(sql: string, bindings: readonly unknown[] = []) =>
    Effect.runPromise(d1.first<T>({ sql, bindings }));

describe('favicon durable job repository', () => {
    it('admits one active job per feed and completes a duplicate-safe claim', async () => {
        const now = 2_200_000_000_000;
        const feedId = await insertSubscribedFeed(970_000, now);
        await expect(repository.listStaleFeedIds(now, 5)).resolves.toContain(
            feedId,
        );

        await expect(
            repository.createJob({
                jobId: 970_010,
                outboxId: 970_011,
                operationId: 'favicon-refresh:workerd-one',
                feedId,
                cutoff: now,
                force: false,
                maxAttempts: 6,
                now,
            }),
        ).resolves.toBe(true);
        await expect(
            repository.createJob({
                jobId: 970_012,
                outboxId: 970_013,
                operationId: 'favicon-refresh:workerd-duplicate',
                feedId,
                cutoff: now,
                force: false,
                maxAttempts: 6,
                now,
            }),
        ).resolves.toBe(false);

        const [message] = await repository.leaseOutbox({
            owner: 'dispatcher',
            now: now + 1,
            leaseMs: 60_000,
            limit: 1,
        });
        expect(message?.operationId).toBe('favicon-refresh:workerd-one');
        if (message === undefined) throw new Error('Expected favicon outbox');
        await repository.markDispatched(message, now + 2);

        const claimed = await repository.claimJob({
            operationId: message.operationId,
            owner: 'consumer',
            now: now + 3,
            leaseMs: 300_000,
        });
        expect(claimed).toMatchObject({
            type: 'claimed',
            claim: { feedId, attemptCount: 1 },
        });
        if (claimed.type !== 'claimed') throw new Error('Expected claim');
        const reclaimed = await repository.claimJob({
            operationId: message.operationId,
            owner: 'replacement',
            now: now + 300_004,
            leaseMs: 300_000,
        });
        expect(reclaimed).toMatchObject({
            type: 'claimed',
            claim: { feedId, attemptCount: 2, leaseOwner: 'replacement' },
        });
        if (reclaimed.type !== 'claimed')
            throw new Error('Expected reclaimed job');
        await repository.completeJob(reclaimed.claim, now + 300_005);
        await expect(
            repository.claimJob({
                operationId: message.operationId,
                owner: 'duplicate',
                now: now + 300_006,
                leaseMs: 300_000,
            }),
        ).resolves.toEqual({ type: 'completed', state: 'succeeded' });
    });

    it('dead-letters an exhausted poison favicon and applies a cooldown', async () => {
        const now = 2_200_001_000_000;
        const feedId = await insertSubscribedFeed(971_000, now);
        const operationId = 'favicon-refresh:workerd-poison';
        await repository.createJob({
            jobId: 971_010,
            outboxId: 971_011,
            operationId,
            feedId,
            cutoff: now,
            force: false,
            maxAttempts: 1,
            now,
        });
        const [message] = await repository.leaseOutbox({
            owner: 'dispatcher',
            now: now + 1,
            leaseMs: 60_000,
            limit: 1,
            operationId,
        });
        if (message === undefined) throw new Error('Expected poison outbox');
        await repository.markDispatched(message, now + 2);
        const claimed = await repository.claimJob({
            operationId,
            owner: 'consumer',
            now: now + 3,
            leaseMs: 300_000,
        });
        if (claimed.type !== 'claimed') throw new Error('Expected claim');

        await expect(
            repository.recordFailure({
                claim: claimed.claim,
                now: now + 4,
                availableAt: now + 30_004,
                errorClass: 'FaviconDiscoveryError',
            }),
        ).resolves.toEqual({ terminal: true });
        await expect(
            first<{
                readonly state: string;
                readonly favicon_updated_at: number;
            }>(
                `SELECT j.state, f.favicon_updated_at
                 FROM jobs j
                 JOIN feeds f ON f.id = json_extract(j.payload_json, '$.feedId')
                 WHERE j.operation_id = ? AND j.kind = ?`,
                [operationId, FAVICON_REFRESH_JOB_KIND],
            ),
        ).resolves.toEqual({
            state: 'dead_lettered',
            favicon_updated_at: now + 4,
        });
        await expect(
            repository.listStaleFeedIds(now + 5 - 30 * 24 * 60 * 60_000, 5),
        ).resolves.not.toContain(feedId);
        await expect(
            first<{ readonly state: string; readonly sent_at: number | null }>(
                `SELECT state, sent_at FROM outbox_messages
                 WHERE job_id = (SELECT id FROM jobs WHERE operation_id = ?)`,
                [operationId],
            ),
        ).resolves.toEqual({ state: 'dead_lettered', sent_at: null });
    });

    it('admits an owned manual command for a fresh favicon', async () => {
        const now = 2_200_001_500_000;
        const feedId = await insertSubscribedFeed(971_500, now);
        await Effect.runPromise(
            d1.run({
                sql: `UPDATE feeds SET favicon_updated_at = ? WHERE id = ?`,
                bindings: [now, feedId],
            }),
        );

        await expect(
            repository.createJob({
                jobId: 971_510,
                outboxId: 971_511,
                operationId: 'favicon-refresh:fresh-scheduled',
                feedId,
                cutoff: now - 30 * 24 * 60 * 60_000,
                force: false,
                maxAttempts: 6,
                now,
            }),
        ).resolves.toBe(false);
        await expect(
            repository.createJob({
                jobId: 971_512,
                outboxId: 971_513,
                operationId: 'favicon-refresh:fresh-manual',
                feedId,
                cutoff: now - 30 * 24 * 60 * 60_000,
                force: true,
                maxAttempts: 6,
                now,
            }),
        ).resolves.toBe(true);
    });

    it('reopens an old sent operation without changing its identity', async () => {
        const now = 2_200_002_000_000;
        const feedId = await insertSubscribedFeed(972_000, now);
        const operationId = 'favicon-refresh:workerd-redrive';
        await repository.createJob({
            jobId: 972_010,
            outboxId: 972_011,
            operationId,
            feedId,
            cutoff: now,
            force: false,
            maxAttempts: 6,
            now,
        });
        const [message] = await repository.leaseOutbox({
            owner: 'dispatcher',
            now: now + 1,
            leaseMs: 60_000,
            limit: 1,
            operationId,
        });
        if (message === undefined) throw new Error('Expected redrive outbox');
        await repository.markDispatched(message, now + 2);

        await expect(
            repository.reconcileStrandedJobs({
                now: now + 1_000_000,
                staleBefore: now + 900_000,
                limit: 1,
            }),
        ).resolves.toEqual({ redriven: 1, deadLettered: 0 });
        await expect(
            first<{
                readonly job_state: string;
                readonly outbox_state: string;
                readonly topic: string;
                readonly payload_json: string;
            }>(
                `SELECT j.state AS job_state, o.state AS outbox_state,
                        o.topic, o.payload_json
                 FROM jobs j JOIN outbox_messages o ON o.job_id = j.id
                 WHERE j.operation_id = ?`,
                [operationId],
            ),
        ).resolves.toEqual({
            job_state: 'pending',
            outbox_state: 'pending',
            topic: FAVICON_REFRESH_TOPIC,
            payload_json: JSON.stringify({ operationId }),
        });
    });

    it('closes an expired outbox lease whose job already succeeded', async () => {
        const now = 2_200_003_000_000;
        const feedId = await insertSubscribedFeed(973_000, now);
        const operationId = 'favicon-refresh:workerd-lost-dispatch';
        await repository.createJob({
            jobId: 973_010,
            outboxId: 973_011,
            operationId,
            feedId,
            cutoff: now,
            force: false,
            maxAttempts: 6,
            now,
        });
        const [message] = await repository.leaseOutbox({
            owner: 'dispatcher',
            now: now + 1,
            leaseMs: 60_000,
            limit: 1,
            operationId,
        });
        if (message === undefined) throw new Error('Expected favicon outbox');

        // The Queue send succeeded but markDispatched never committed. The
        // consumer still claims the pending job and completes it.
        const claimed = await repository.claimJob({
            operationId,
            owner: 'consumer',
            now: now + 2_000,
            leaseMs: 300_000,
        });
        if (claimed.type !== 'claimed') throw new Error('Expected claim');
        await repository.completeJob(claimed.claim, now + 3_000);

        const outbox = () =>
            first<{
                readonly state: string;
                readonly lease_owner: string | null;
                readonly sent_at: number | null;
            }>(
                `SELECT state, lease_owner, sent_at FROM outbox_messages
                 WHERE id = ?`,
                [message.id],
            );
        const jobExists = async () =>
            (await first('SELECT id FROM jobs WHERE id = ?', [
                message.jobId,
            ])) !== null;

        // The dispatcher still holds an unexpired lease.
        await expect(
            repository.leaseOutbox({
                owner: 'recovery',
                now: now + 30_000,
                leaseMs: 60_000,
                limit: 1,
                operationId,
            }),
        ).resolves.toEqual([]);
        await expect(outbox()).resolves.toEqual({
            state: 'leased',
            lease_owner: 'dispatcher',
            sent_at: null,
        });
        await repository.cleanupTerminalJobs(now + 3_001, 100);
        await expect(jobExists()).resolves.toBe(true);

        await expect(
            repository.leaseOutbox({
                owner: 'recovery',
                now: now + 61_001,
                leaseMs: 60_000,
                limit: 1,
                operationId,
            }),
        ).resolves.toEqual([]);
        await expect(outbox()).resolves.toEqual({
            state: 'sent',
            lease_owner: null,
            sent_at: now + 61_001,
        });

        await repository.cleanupTerminalJobs(now + 3_001, 100);
        await expect(jobExists()).resolves.toBe(false);
        await expect(outbox()).resolves.toBeNull();
    });

    it.each([
        ['dead_lettered', 974_000],
        ['canceled', 975_000],
    ] as const)(
        'dead-letters an expired outbox lease whose job is %s',
        async (jobState, seed) => {
            const now = 2_200_004_000_000 + seed;
            const feedId = await insertSubscribedFeed(seed, now);
            const operationId = `favicon-refresh:workerd-${jobState}`;
            await repository.createJob({
                jobId: seed + 10,
                outboxId: seed + 11,
                operationId,
                feedId,
                cutoff: now,
                force: false,
                maxAttempts: 6,
                now,
            });
            const [message] = await repository.leaseOutbox({
                owner: 'dispatcher',
                now: now + 1,
                leaseMs: 60_000,
                limit: 1,
                operationId,
            });
            if (message === undefined)
                throw new Error('Expected favicon outbox');
            await Effect.runPromise(
                d1.run({
                    sql: `UPDATE jobs SET state = ?, completed_at = ?,
                            updated_at = ?
                          WHERE id = ?`,
                    bindings: [jobState, now + 2, now + 2, message.jobId],
                }),
            );

            await expect(
                repository.leaseOutbox({
                    owner: 'recovery',
                    now: now + 61_001,
                    leaseMs: 60_000,
                    limit: 1,
                    operationId,
                }),
            ).resolves.toEqual([]);
            await expect(
                first(
                    `SELECT state, lease_owner, lease_expires_at, sent_at
                     FROM outbox_messages WHERE id = ?`,
                    [message.id],
                ),
            ).resolves.toEqual({
                state: 'dead_lettered',
                lease_owner: null,
                lease_expires_at: null,
                sent_at: null,
            });
        },
    );

    it('deletes bounded old terminal jobs without deleting protected work', async () => {
        const now = 2_200_007_000_000;
        const old = now - 100 * 24 * 60 * 60_000;
        const cutoff = now - 90 * 24 * 60 * 60_000;
        const feedId = await insertSubscribedFeed(976_000, now);
        const jobs = [
            { id: 976_100, state: 'succeeded', completedAt: old },
            { id: 976_110, state: 'canceled', completedAt: old + 1 },
            { id: 976_120, state: 'succeeded', completedAt: now - 1 },
            { id: 976_130, state: 'pending', completedAt: null },
            { id: 976_140, state: 'succeeded', completedAt: old + 2 },
            { id: 976_150, state: 'dead_lettered', completedAt: old + 3 },
            // Old and terminal, but a dispatcher still holds its message.
            { id: 976_160, state: 'canceled', completedAt: old + 4 },
        ] as const;
        await Effect.runPromise(
            d1.batch(
                jobs.flatMap((job) => {
                    const leased = job.id === 976_160;
                    return [
                        {
                            sql: `INSERT INTO jobs (
                                    id, operation_id, kind, state, payload_json,
                                    max_attempts, available_at, completed_at,
                                    created_at, updated_at
                                ) VALUES (?, ?, ?, ?, ?, 6, ?, ?, ?, ?)`,
                            bindings: [
                                job.id,
                                `favicon-refresh:retention-${job.id}`,
                                FAVICON_REFRESH_JOB_KIND,
                                job.state,
                                JSON.stringify({ feedId }),
                                old,
                                job.completedAt,
                                old,
                                job.completedAt ?? old,
                            ],
                        },
                        {
                            sql: `INSERT INTO outbox_messages (
                                    id, job_id, topic, payload_json, state,
                                    available_at, lease_owner, lease_expires_at,
                                    sent_at, created_at, updated_at
                                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                            bindings: [
                                job.id + 1,
                                job.id,
                                FAVICON_REFRESH_TOPIC,
                                JSON.stringify({
                                    operationId: `favicon-refresh:retention-${job.id}`,
                                }),
                                leased ? 'leased' : 'sent',
                                old,
                                leased ? 'retention-lease' : null,
                                leased ? now + 60_000 : null,
                                leased ? null : old,
                                old,
                                old,
                            ],
                        },
                    ];
                }),
            ),
        );
        const remaining = async () =>
            (
                await Effect.runPromise(
                    d1.all<{ id: number }>({
                        sql: `SELECT id FROM jobs
                              WHERE id BETWEEN 976100 AND 976160 ORDER BY id`,
                    }),
                )
            ).results.map(({ id }) => id);

        // The limit takes the oldest first.
        await expect(repository.cleanupTerminalJobs(cutoff, 1)).resolves.toBe(
            1,
        );
        await expect(remaining()).resolves.toEqual([
            976_110, 976_120, 976_130, 976_140, 976_150, 976_160,
        ]);
        await expect(repository.cleanupTerminalJobs(cutoff, 10)).resolves.toBe(
            3,
        );
        await expect(remaining()).resolves.toEqual([976_120, 976_130, 976_160]);
        await expect(
            Effect.runPromise(
                d1.all<{ job_id: number }>({
                    sql: `SELECT job_id FROM outbox_messages
                          WHERE job_id BETWEEN 976100 AND 976160
                          ORDER BY job_id`,
                }),
            ).then((result) => result.results.map(({ job_id }) => job_id)),
        ).resolves.toEqual([976_120, 976_130, 976_160]);
    });
});

const outcome = (operationId: string) =>
    first<Record<string, unknown>>(
        `SELECT j.state AS job_state, j.attempt_count AS job_attempts,
                j.completed_at, j.lease_owner AS job_lease_owner,
                j.last_error_class AS job_error,
                o.state AS outbox_state, o.attempt_count AS outbox_attempts,
                o.sent_at, o.available_at, o.lease_owner AS outbox_lease_owner,
                o.last_error_class AS outbox_error,
                f.favicon_updated_at
         FROM jobs j
         JOIN outbox_messages o ON o.job_id = j.id
         JOIN feeds f ON f.id = json_extract(j.payload_json, '$.feedId')
         WHERE j.operation_id = ?`,
        [operationId],
    );

describe('favicon durable job recovery', () => {
    it('dead-letters a running job whose lease expired', async () => {
        const now = 2_200_004_000_000;
        const feedId = await insertSubscribedFeed(980_000, now);
        const operationId = 'favicon-refresh:workerd-stale-lease';
        await repository.createJob({
            jobId: 980_010,
            outboxId: 980_011,
            operationId,
            feedId,
            cutoff: now,
            force: false,
            maxAttempts: 1,
            now,
        });
        const [message] = await repository.leaseOutbox({
            owner: 'dispatcher',
            now: now + 1,
            leaseMs: 60_000,
            limit: 1,
            operationId,
        });
        if (message === undefined) throw new Error('Expected favicon outbox');
        await repository.markDispatched(message, now + 2);
        const claimed = await repository.claimJob({
            operationId,
            owner: 'consumer',
            now: now + 3,
            leaseMs: 1_000,
        });
        expect(claimed.type).toBe('claimed');

        await expect(repository.recoverStaleJobs(now + 500, 10)).resolves.toBe(
            0,
        );
        await expect(
            repository.recoverStaleJobs(now + 2_000, 10),
        ).resolves.toBe(1);
        await expect(outcome(operationId)).resolves.toEqual({
            job_state: 'dead_lettered',
            job_attempts: 1,
            completed_at: now + 2_000,
            job_lease_owner: null,
            job_error: 'stale_lease',
            outbox_state: 'dead_lettered',
            outbox_attempts: 0,
            sent_at: null,
            available_at: now,
            outbox_lease_owner: null,
            outbox_error: 'stale_lease',
            favicon_updated_at: now + 2_000,
        });
    });

    it('dead-letters a lost delivery whose job used its last attempt', async () => {
        const now = 2_200_005_000_000;
        const feedId = await insertSubscribedFeed(981_000, now);
        const operationId = 'favicon-refresh:workerd-redrive-exhausted';
        await repository.createJob({
            jobId: 981_010,
            outboxId: 981_011,
            operationId,
            feedId,
            cutoff: now,
            force: false,
            maxAttempts: 1,
            now,
        });
        const [message] = await repository.leaseOutbox({
            owner: 'dispatcher',
            now: now + 1,
            leaseMs: 60_000,
            limit: 1,
            operationId,
        });
        if (message === undefined) throw new Error('Expected favicon outbox');
        await repository.markDispatched(message, now + 2);
        await Effect.runPromise(
            d1.run({
                sql: `UPDATE jobs SET attempt_count = max_attempts
                      WHERE operation_id = ?`,
                bindings: [operationId],
            }),
        );

        await expect(
            repository.reconcileStrandedJobs({
                now: now + 1_000_000,
                staleBefore: now + 900_000,
                limit: 1,
            }),
        ).resolves.toEqual({ redriven: 0, deadLettered: 1 });
        await expect(outcome(operationId)).resolves.toEqual({
            job_state: 'dead_lettered',
            job_attempts: 1,
            completed_at: now + 1_000_000,
            job_lease_owner: null,
            job_error: 'queue_redrive_exhausted',
            outbox_state: 'dead_lettered',
            outbox_attempts: 0,
            sent_at: null,
            available_at: now,
            outbox_lease_owner: null,
            outbox_error: 'queue_redrive_exhausted',
            favicon_updated_at: now + 1_000_000,
        });
    });

    it('dead-letters a job once its Queue sends are exhausted', async () => {
        const now = 2_200_006_000_000;
        const feedId = await insertSubscribedFeed(982_000, now);
        const operationId = 'favicon-refresh:workerd-send-exhausted';
        await repository.createJob({
            jobId: 982_010,
            outboxId: 982_011,
            operationId,
            feedId,
            cutoff: now,
            force: false,
            maxAttempts: 6,
            now,
        });
        let at = now;
        for (let attempt = 1; attempt <= 10; attempt += 1) {
            at += 1_000;
            const [message] = await repository.leaseOutbox({
                owner: 'dispatcher',
                now: at,
                leaseMs: 60_000,
                limit: 1,
                operationId,
            });
            if (message === undefined)
                throw new Error(`Expected outbox lease ${attempt}`);
            await repository.releaseOutbox({
                message,
                now: at + 1,
                availableAt: at + 2,
                errorClass: 'QueueSendError',
            });
        }

        await expect(
            repository.leaseOutbox({
                owner: 'dispatcher',
                now: at + 1_000,
                leaseMs: 60_000,
                limit: 1,
                operationId,
            }),
        ).resolves.toEqual([]);
        await expect(outcome(operationId)).resolves.toEqual({
            job_state: 'dead_lettered',
            job_attempts: 0,
            completed_at: at + 1,
            job_lease_owner: null,
            job_error: 'QueueSendError',
            outbox_state: 'dead_lettered',
            outbox_attempts: 10,
            sent_at: null,
            available_at: at + 2,
            outbox_lease_owner: null,
            outbox_error: 'QueueSendError',
            favicon_updated_at: at + 1,
        });
    });
});
