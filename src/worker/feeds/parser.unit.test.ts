import { describe, expect, it } from 'vitest';

import { MAX_FEED_ENTRIES, type ParsedFeed, parseFeedDocument } from './parser';
import { MAX_CONTENT_BYTES } from './sanitize';

const finalUrl = new URL('https://feeds.example.com/path/feed.xml');
const fetchedAt = Date.parse('2026-07-18T12:00:00Z');
const bytes = (xml: string) => new TextEncoder().encode(xml);
const parse = (xml: string): Promise<ParsedFeed> =>
    parseFeedDocument(bytes(xml), { finalUrl, fetchedAt });
const hex = (value: Uint8Array) =>
    Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
const digest = async (value: string) =>
    new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)),
    );

const expectBatchAndPublishedOrder = (
    feed: ParsedFeed,
    insertionOrder: readonly string[],
    publishedOrder: readonly string[],
) => {
    const assigned = feed.entries.map((entry, index) => ({
        id: index + 1,
        sourceId: entry.sourceId,
        publishedAt: entry.publishedAt,
    }));
    expect(assigned.map(({ id, sourceId }) => [sourceId, id])).toEqual(
        insertionOrder.map((sourceId, index) => [sourceId, index + 1]),
    );
    expect(
        assigned
            .toSorted(
                (left, right) =>
                    right.publishedAt - left.publishedAt || right.id - left.id,
            )
            .map(({ sourceId }) => sourceId),
    ).toEqual(publishedOrder);
};

describe('feed parser', () => {
    it('uses stable identity hashes across source reordering and skips duplicates', async () => {
        const item = (id: string) =>
            `<item><guid>${id}</guid><title>${id}</title><pubDate>2026-07-18T10:00:00Z</pubDate></item>`;
        const first = await parse(
            `<rss><channel><title>x</title>${item('a')}${item('b')}${item('a')}</channel></rss>`,
        );
        const second = await parse(
            `<rss><channel><title>x</title>${item('b')}${item('a')}</channel></rss>`,
        );

        expect(first.entries).toHaveLength(2);
        expect(
            hex(
                first.entries.find((entry) => entry.sourceId === 'a')
                    ?.deduplicationKey ?? new Uint8Array(),
            ),
        ).toBe(
            hex(
                second.entries.find((entry) => entry.sourceId === 'a')
                    ?.deduplicationKey ?? new Uint8Array(),
            ),
        );
    });

    it('keeps source IDs canonical when an entry also has a URL', async () => {
        const feed = await parse(`<rss><channel><title>x</title>
            <item><guid>guid-1</guid><link>/posts/1</link><title>Linked</title></item>
        </channel></rss>`);
        const linked = feed.entries.find(
            (entry) => entry.sourceId === 'guid-1',
        );

        expect(linked?.sourceIdentity).toBe('id:guid-1');
        expect(hex(linked?.deduplicationKey ?? new Uint8Array())).toBe(
            hex(await digest('id:guid-1')),
        );
    });

    it('orders RSS batches oldest-first and preserves source-order ties for readers', async () => {
        const feed = await parse(`<rss><channel><title>x</title>
            <item><guid>rss-newest</guid><pubDate>2026-07-18T11:00:00Z</pubDate></item>
            <item><guid>rss-equal-first</guid><pubDate>2026-07-18T10:00:00Z</pubDate></item>
            <item><guid>rss-equal-second</guid><pubDate>2026-07-18T10:00:00Z</pubDate></item>
            <item><guid>rss-oldest</guid><pubDate>2026-07-18T09:00:00Z</pubDate></item>
        </channel></rss>`);

        expectBatchAndPublishedOrder(
            feed,
            ['rss-oldest', 'rss-equal-second', 'rss-equal-first', 'rss-newest'],
            ['rss-newest', 'rss-equal-first', 'rss-equal-second', 'rss-oldest'],
        );
    });

    it('orders Atom batches oldest-first and preserves source-order ties for readers', async () => {
        const feed =
            await parse(`<feed xmlns="http://www.w3.org/2005/Atom"><title>x</title>
            <entry><id>atom-newest</id><published>2026-07-18T11:00:00Z</published></entry>
            <entry><id>atom-equal-first</id><published>2026-07-18T10:00:00Z</published></entry>
            <entry><id>atom-equal-second</id><published>2026-07-18T10:00:00Z</published></entry>
            <entry><id>atom-oldest</id><published>2026-07-18T09:00:00Z</published></entry>
        </feed>`);

        expectBatchAndPublishedOrder(
            feed,
            [
                'atom-oldest',
                'atom-equal-second',
                'atom-equal-first',
                'atom-newest',
            ],
            [
                'atom-newest',
                'atom-equal-first',
                'atom-equal-second',
                'atom-oldest',
            ],
        );
    });

    it('orders JSON batches oldest-first and preserves source-order ties for readers', async () => {
        const item = (id: string, date: string) => ({
            id,
            date_published: date,
            content_text: id,
        });
        const feed = await parse(
            JSON.stringify({
                version: 'https://jsonfeed.org/version/1.1',
                title: 'x',
                items: [
                    item('json-newest', '2026-07-18T11:00:00Z'),
                    item('json-equal-first', '2026-07-18T10:00:00Z'),
                    item('json-equal-second', '2026-07-18T10:00:00Z'),
                    item('json-oldest', '2026-07-18T09:00:00Z'),
                ],
            }),
        );

        expectBatchAndPublishedOrder(
            feed,
            [
                'json-oldest',
                'json-equal-second',
                'json-equal-first',
                'json-newest',
            ],
            [
                'json-newest',
                'json-equal-first',
                'json-equal-second',
                'json-oldest',
            ],
        );
    });

    it.each(['RSS', 'Atom', 'JSON'] as const)(
        'keeps only the newest twenty %s entries',
        async (kind) => {
            const count = 53;
            const dated = Array.from({ length: count }, (_, index) => ({
                id: `${kind.toLowerCase()}-${index}`,
                date: new Date(fetchedAt - index * 60_000).toISOString(),
            })).reverse();
            const document =
                kind === 'RSS'
                    ? `<rss><channel><title>x</title>${dated
                          .map(
                              ({ id, date }) =>
                                  `<item><guid>${id}</guid><pubDate>${date}</pubDate></item>`,
                          )
                          .join('')}</channel></rss>`
                    : kind === 'Atom'
                      ? `<feed><title>x</title>${dated
                            .map(
                                ({ id, date }) =>
                                    `<entry><id>${id}</id><updated>${date}</updated></entry>`,
                            )
                            .join('')}</feed>`
                      : JSON.stringify({
                            version: 'https://jsonfeed.org/version/1.1',
                            title: 'x',
                            items: dated.map(({ id, date }) => ({
                                id,
                                date_published: date,
                                content_text: id,
                            })),
                        });

            const feed = await parse(document);

            expect(feed.entries).toHaveLength(MAX_FEED_ENTRIES);
            expect(feed.entries.map((entry) => entry.sourceId)).toEqual(
                Array.from(
                    { length: MAX_FEED_ENTRIES },
                    (_, index) =>
                        `${kind.toLowerCase()}-${MAX_FEED_ENTRIES - 1 - index}`,
                ),
            );
        },
    );

    it('applies the limit after future-date filtering and deduplication', async () => {
        const items = Array.from(
            { length: MAX_FEED_ENTRIES - 1 },
            (_, index) =>
                `<item><guid>${index}</guid><title>${index}</title></item>`,
        ).join('');
        const feed = await parse(`<rss><channel><title>x</title>${items}
            <item><guid>0</guid><title>duplicate</title></item>
            <item><guid>future</guid><title>future</title><pubDate>2999-01-01T00:00:00Z</pubDate></item>
            <item><guid>19</guid><title>last unique</title></item>
            <item><guid>20</guid><title>truncated</title></item>
        </channel></rss>`);

        expect(feed.entries).toHaveLength(MAX_FEED_ENTRIES);
        expect(feed.entries.some((entry) => entry.sourceId === '19')).toBe(
            true,
        );
        expect(feed.entries.some((entry) => entry.sourceId === '20')).toBe(
            false,
        );
    });

    it.each(['RSS', 'Atom', 'JSON'] as const)(
        'selects twenty entries from %s documents containing over 1,000 items',
        async (kind) => {
            const count = 1_005;
            const document =
                kind === 'RSS'
                    ? `<rss><channel><title>x</title>${Array.from(
                          { length: count },
                          (_, index) =>
                              `<item><guid>${index}</guid><title>${index}</title></item>`,
                      ).join('')}</channel></rss>`
                    : kind === 'Atom'
                      ? `<feed><title>x</title>${Array.from(
                            { length: count },
                            (_, index) =>
                                `<entry><id>${index}</id><title>${index}</title></entry>`,
                        ).join('')}</feed>`
                      : JSON.stringify({
                            version: 'https://jsonfeed.org/version/1.1',
                            title: 'x',
                            items: Array.from(
                                { length: count },
                                (_, index) => ({
                                    id: String(index),
                                    content_text: String(index),
                                }),
                            ),
                        });

            const feed = await parse(document);

            expect(feed.entries).toHaveLength(MAX_FEED_ENTRIES);
            expect(feed.entries[0]?.sourceId).toBe('19');
            expect(feed.entries.at(-1)?.sourceId).toBe('0');
        },
    );

    it('uses fetch time for missing or invalid dates without feed-date leakage', async () => {
        const feed = await parse(`<rss><channel>
            <title>x</title>
            <lastBuildDate>2026-07-18T10:00:00Z</lastBuildDate>
            <item><guid>missing</guid><title>Missing date</title></item>
            <item><guid>invalid</guid><title>Invalid date</title><pubDate>not-a-date</pubDate></item>
            <item><guid>pre-epoch</guid><title>Pre-epoch date</title><pubDate>1960-01-01T00:00:00Z</pubDate></item>
            <item><guid>updated</guid><title>Updated fallback</title><updated>2026-07-18T11:00:00Z</updated></item>
        </channel></rss>`);

        expect(feed.entries.map((entry) => entry.sourceId)).toEqual([
            'pre-epoch',
            'invalid',
            'missing',
            'updated',
        ]);
        expect(feed.entries[0]).toMatchObject({
            publishedAt: fetchedAt,
            sourceUpdatedAt: null,
        });
        expect(feed.entries[1]).toMatchObject({
            publishedAt: fetchedAt,
            sourceUpdatedAt: null,
        });
        expect(feed.entries[2]).toMatchObject({
            publishedAt: fetchedAt,
            sourceUpdatedAt: null,
        });
        expect(feed.entries[3]).toMatchObject({
            publishedAt: Date.parse('2026-07-18T11:00:00Z'),
            sourceUpdatedAt: Date.parse('2026-07-18T11:00:00Z'),
        });
    });

    it('classifies sanitized content above the D1 bound without returning HTML', async () => {
        const content = 'a'.repeat(MAX_CONTENT_BYTES + 1);
        const feed = await parse(`<rss><channel><title>x</title><item>
            <guid>large</guid><title>Large</title><description><![CDATA[${content}]]></description>
        </item></channel></rss>`);

        expect(feed.entries[0]).toMatchObject({
            contentStatus: 'oversized',
            contentHtml: null,
            contentEncodedSize: MAX_CONTENT_BYTES + 1,
        });
    });
});
