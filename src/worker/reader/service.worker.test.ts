import { env } from 'cloudflare:workers';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { buildService } from '../test/services';
import { Reader } from './service';

const contentHtml =
    '<p><img src="https://tracker.example/pixel.gif"><img src="/photo.png"></p>';

const seed = () =>
    env.DB.batch([
        env.DB.prepare(
            `INSERT INTO users (id, webauthn_user_handle, username, email,
                display_name, created_at, updated_at)
             VALUES (2, randomblob(32), 'privacy', 'privacy@example.test', 'P', 1, 1)`,
        ),
        env.DB.prepare(
            `INSERT INTO subscription_categories (id, user_id, name, created_at, updated_at)
             VALUES (3, 2, 'News', 1, 1)`,
        ),
        env.DB.prepare(
            `INSERT INTO feeds (id, name, feed_url, next_refresh_at, created_at, updated_at)
             VALUES (7, 'Feed', 'https://publisher.example.test/feed', 1, 1, 1)`,
        ),
        env.DB.prepare(
            `INSERT INTO feed_subscriptions (user_id, feed_id, category_id, created_at, updated_at)
             VALUES (2, 7, 3, 1, 1)`,
        ),
        env.DB.prepare(
            `INSERT INTO entries (id, feed_id, deduplication_key, title, url,
                published_at, content_status, created_at, updated_at)
             VALUES (41, 7, randomblob(32), 'Article',
                'https://publisher.example.test/posts/one', 1, 'stored', 1, 1)`,
        ),
        env.DB.prepare(
            `INSERT INTO entry_contents (entry_id, content_html, content_hash,
                encoded_size_bytes, created_at, updated_at)
             VALUES (41, ?, randomblob(32), ?, 1, 1)`,
        ).bind(contentHtml, new TextEncoder().encode(contentHtml).byteLength),
    ]);

describe('reader article privacy', () => {
    it('never exposes remote article image sources to the browser', async () => {
        await seed();
        const reader = buildService(Reader.make({ proxyImages: true }));

        await expect(
            Effect.runPromise(reader.findEntry(2, 41)),
        ).resolves.toMatchObject({
            id: 41,
            contentHtml:
                '<p><img src="/api/images/entries/41/1"><img src="/api/images/entries/41/2"></p>',
        });
    });
});
