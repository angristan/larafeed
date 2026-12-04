import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { Forbidden } from '../auth/errors';
import { d1 } from '../test/d1';
import { buildService } from '../test/services';
import { AccountConflict } from './errors';
import { AccountRepository } from './repository';

const repository = buildService(AccountRepository.make);
const now = 1_900_000_000_000;
const bytes = (value: number) => new Uint8Array(32).fill(value % 251 || 1);

const insertUser = (id: number, username: string, isAdmin = false) =>
    d1.run({
        sql: `INSERT INTO users (
                id, webauthn_user_handle, username, email, display_name,
                is_admin, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        bindings: [
            id,
            bytes(id),
            username,
            `${username}@example.test`,
            username,
            isAdmin ? 1 : 0,
            now,
            now,
        ],
    });
const insertSession = (id: number, userId: number) =>
    d1.run({
        sql: `INSERT INTO sessions (
                id, user_id, token_hash, csrf_token_hash,
                expires_at, last_seen_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        bindings: [
            id,
            userId,
            bytes(id + 17),
            bytes(id + 29),
            now + 10_000,
            now,
            now,
        ],
    });
const insertFeed = (id: number) =>
    d1.run({
        sql: `INSERT INTO feeds (
                id, name, feed_url, next_refresh_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?)`,
        bindings: [
            id,
            `Feed ${id}`,
            `https://feed-${id}.example.test/rss`,
            now,
            now,
            now,
        ],
    });
const subscribe = (userId: number, feedId: number, categoryId: number) =>
    d1.batch([
        {
            sql: `INSERT INTO subscription_categories (
                    id, user_id, name, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?)`,
            bindings: [categoryId, userId, `Category ${categoryId}`, now, now],
        },
        {
            sql: `INSERT INTO feed_subscriptions (
                    user_id, feed_id, category_id, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?)`,
            bindings: [userId, feedId, categoryId, now, now],
        },
    ]);

const count = async (sql: string, bindings: readonly unknown[] = []) => {
    const row = await Effect.runPromise(
        d1.first<{ count: number }>({ sql, bindings }),
    );
    return row?.count ?? -1;
};

describe('account D1 repository', () => {
    it('updates profiles uniquely and wipes only reader data', async () => {
        const userId = 930_001;
        const otherId = 930_002;
        const ownFeed = 931_001;
        const sharedFeed = 931_002;
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(userId, 'wipe-reader');
                yield* insertUser(otherId, 'shared-reader');
                yield* insertSession(930_010, userId);
                yield* insertFeed(ownFeed);
                yield* insertFeed(sharedFeed);
                yield* subscribe(userId, ownFeed, 932_001);
                yield* subscribe(userId, sharedFeed, 932_002);
                yield* subscribe(otherId, sharedFeed, 932_003);
                yield* d1.batch([
                    {
                        sql: `INSERT INTO opml_imports (
                                id, user_id, state, total_items, created_at, updated_at
                            ) VALUES (?, ?, 'pending', 1, ?, ?)`,
                        bindings: [934_003, userId, now, now],
                    },
                    {
                        sql: `INSERT INTO opml_import_items (
                                id, import_id, user_id, position, operation_id,
                                feed_url, normalized_feed_url,
                                state, created_at, updated_at
                            ) VALUES (?, ?, ?, 0, ?, ?, ?, 'pending', ?, ?)`,
                        bindings: [
                            934_004,
                            934_003,
                            userId,
                            'wipe-opml-operation',
                            'https://wipe-opml.example.test/feed',
                            'https://wipe-opml.example.test/feed',
                            now,
                            now,
                        ],
                    },
                ]);
            }),
        );

        await expect(
            Effect.runPromise(
                repository.updateProfile({
                    userId,
                    email: 'updated@example.test',
                    displayName: 'Updated reader',
                    eventId: 933_001,
                    now: now + 1,
                }),
            ),
        ).resolves.toMatchObject({
            email: 'updated@example.test',
            displayName: 'Updated reader',
        });
        await expect(
            Effect.runPromise(
                repository.updateProfile({
                    userId,
                    email: 'shared-reader@example.test',
                    displayName: 'Duplicate',
                    eventId: 933_002,
                    now: now + 2,
                }),
            ),
        ).rejects.toMatchObject({
            _tag: 'AccountConflict',
            field: 'email',
        });

        await expect(
            Effect.runPromise(
                repository.wipeReaderData({
                    userId,
                    sessionId: 999_999,
                    eventId: 933_003,
                    now: now + 3,
                }),
            ),
        ).rejects.toBeInstanceOf(AccountConflict);
        expect(
            await count(
                'SELECT COUNT(*) AS count FROM feed_subscriptions WHERE user_id = ?',
                [userId],
            ),
        ).toBe(2);

        await Effect.runPromise(
            repository.wipeReaderData({
                userId,
                sessionId: 930_010,
                eventId: 933_004,
                now: now + 4,
            }),
        );
        expect(
            await count('SELECT COUNT(*) AS count FROM users WHERE id = ?', [
                userId,
            ]),
        ).toBe(1);
        expect(
            await count(
                'SELECT COUNT(*) AS count FROM feed_subscriptions WHERE user_id = ?',
                [userId],
            ),
        ).toBe(0);
        expect(
            await count('SELECT COUNT(*) AS count FROM feeds WHERE id = ?', [
                ownFeed,
            ]),
        ).toBe(0);
        expect(
            await count('SELECT COUNT(*) AS count FROM feeds WHERE id = ?', [
                sharedFeed,
            ]),
        ).toBe(1);
        expect(
            await count(
                "SELECT COUNT(*) AS count FROM security_events WHERE kind = 'account.reader.wiped'",
            ),
        ).toBe(1);
        expect(
            await count(
                'SELECT COUNT(*) AS count FROM opml_imports WHERE user_id = ?',
                [userId],
            ),
        ).toBe(0);
    });

    it('protects the last administrator while deleting ordinary accounts', async () => {
        const adminId = 940_001;
        const memberId = 940_002;
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(adminId, 'only-admin', true);
                yield* insertUser(memberId, 'departing-member');
                yield* insertSession(940_010, adminId);
                yield* insertSession(940_011, memberId);
            }),
        );

        await expect(
            Effect.runPromise(
                repository.deleteAccount({
                    userId: adminId,
                    sessionId: 940_010,
                    eventId: 941_001,
                    now: now + 1,
                }),
            ),
        ).rejects.toBeInstanceOf(AccountConflict);
        await expect(
            Effect.runPromise(
                repository.deleteAccount({
                    userId: memberId,
                    sessionId: 940_011,
                    eventId: 941_002,
                    now: now + 2,
                }),
            ),
        ).resolves.toBeUndefined();
        expect(
            await count('SELECT COUNT(*) AS count FROM users WHERE id = ?', [
                memberId,
            ]),
        ).toBe(0);
    });

    it('lists operational state and disables users atomically', async () => {
        const actorId = 950_001;
        const adminId = 950_002;
        const memberId = 950_003;
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(actorId, 'actor-admin', true);
                yield* insertUser(adminId, 'second-admin', true);
                yield* insertUser(memberId, 'managed-member');
                yield* d1.batch([
                    {
                        sql: `INSERT INTO sessions (
                                id, user_id, token_hash, csrf_token_hash,
                                expires_at, last_seen_at, created_at
                            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                        bindings: [
                            951_001,
                            memberId,
                            bytes(11),
                            bytes(12),
                            now + 10_000,
                            now,
                            now,
                        ],
                    },
                    {
                        sql: `INSERT INTO user_access_links (
                                id, user_id, created_by_user_id, purpose,
                                token_hash, expires_at, created_at
                            ) VALUES (?, ?, ?, 'recovery', ?, ?, ?)`,
                        bindings: [
                            951_002,
                            memberId,
                            actorId,
                            bytes(13),
                            now + 10_000,
                            now,
                        ],
                    },
                    {
                        sql: `INSERT INTO passkeys (
                                id, user_id, credential_id, public_key, name,
                                created_at, updated_at
                            ) VALUES (?, ?, ?, ?, 'Key', ?, ?)`,
                        bindings: [
                            951_003,
                            memberId,
                            bytes(14),
                            bytes(15),
                            now,
                            now,
                        ],
                    },
                ]);
            }),
        );

        await expect(
            Effect.runPromise(repository.adminOverview()),
        ).resolves.toMatchObject({
            users: expect.arrayContaining([
                expect.objectContaining({
                    id: memberId,
                    disabledAt: null,
                    passkeyCount: 1,
                    subscriptionCount: 0,
                }),
            ]),
            accessLinks: [
                expect.objectContaining({
                    id: 951_002,
                    username: 'managed-member',
                }),
            ],
        });
        await expect(
            Effect.runPromise(
                repository.setUserDisabled({
                    actorUserId: actorId,
                    targetUserId: actorId,
                    disabled: true,
                    eventId: 952_001,
                    now: now + 1,
                }),
            ),
        ).rejects.toBeInstanceOf(Forbidden);
        await expect(
            Effect.runPromise(
                repository.setUserDisabled({
                    actorUserId: actorId,
                    targetUserId: memberId,
                    disabled: true,
                    eventId: 952_002,
                    now: now + 2,
                }),
            ),
        ).resolves.toMatchObject({ id: memberId, disabledAt: now + 2 });
        expect(
            await count(
                'SELECT COUNT(*) AS count FROM sessions WHERE user_id = ? AND revoked_at = ?',
                [memberId, now + 2],
            ),
        ).toBe(1);
        expect(
            await count(
                'SELECT COUNT(*) AS count FROM user_access_links WHERE user_id = ? AND revoked_at = ?',
                [memberId, now + 2],
            ),
        ).toBe(1);
    });

    it('keeps the sessions of the last active admin when disabling it is refused', async () => {
        const firstId = 953_001;
        const secondId = 953_002;
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(firstId, 'racing-admin-one', true);
                yield* insertUser(secondId, 'racing-admin-two', true);
                // Earlier tests in this file leave active admins behind.
                yield* d1.run({
                    sql: `UPDATE users SET disabled_at = ?
                        WHERE is_admin = 1 AND disabled_at IS NULL
                          AND id NOT IN (?, ?)`,
                    bindings: [now, firstId, secondId],
                });
                yield* insertSession(954_001, firstId);
                yield* d1.run({
                    sql: `INSERT INTO user_access_links (
                            id, user_id, created_by_user_id, purpose,
                            token_hash, expires_at, created_at
                        ) VALUES (?, ?, ?, 'recovery', ?, ?, ?)`,
                    bindings: [
                        954_002,
                        firstId,
                        secondId,
                        bytes(21),
                        now + 10_000,
                        now,
                    ],
                });
            }),
        );

        // Each admin disables the other; the second request was authorized
        // before the first one disabled its actor.
        await Effect.runPromise(
            repository.setUserDisabled({
                actorUserId: firstId,
                targetUserId: secondId,
                disabled: true,
                eventId: 955_001,
                now: now + 1,
            }),
        );
        await expect(
            Effect.runPromise(
                repository.setUserDisabled({
                    actorUserId: secondId,
                    targetUserId: firstId,
                    disabled: true,
                    eventId: 955_002,
                    now: now + 2,
                }),
            ),
        ).rejects.toBeInstanceOf(AccountConflict);

        expect(
            await count(
                'SELECT COUNT(*) AS count FROM users WHERE id = ? AND disabled_at IS NULL',
                [firstId],
            ),
        ).toBe(1);
        expect(
            await count(
                'SELECT COUNT(*) AS count FROM sessions WHERE user_id = ? AND revoked_at IS NULL',
                [firstId],
            ),
        ).toBe(1);
        expect(
            await count(
                'SELECT COUNT(*) AS count FROM user_access_links WHERE user_id = ? AND revoked_at IS NULL',
                [firstId],
            ),
        ).toBe(1);
    });
});
