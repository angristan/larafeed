import { describe, expect, it } from 'vitest';

import { FeedParseError } from './errors';
import { type ParsedFeed, parseFeedDocument } from './parser';

const finalUrl = new URL('https://feeds.example.com/path/feed.xml');
const fetchedAt = Date.parse('2026-07-18T12:00:00Z');
const bytes = (xml: string) => new TextEncoder().encode(xml);
const parse = (xml: string): Promise<ParsedFeed> =>
    parseFeedDocument(bytes(xml), { finalUrl, fetchedAt });

describe('XML feed parser', () => {
    it('normalizes RSS 2 namespaces, arrays, relative links, and content', async () => {
        const feed = await parse(`<?xml version="1.0"?>
            <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
              <channel>
                <title>Example &amp; News</title>
                <link>../home</link>
                <description>Updates</description>
                <image><url>icons/favicon.png</url></image>
                <lastBuildDate>Sat, 18 Jul 2026 10:00:00 GMT</lastBuildDate>
                <item>
                  <guid isPermaLink="false">post-2</guid>
                  <title>Second</title>
                  <link>../posts/2</link>
                  <dc:creator>Alice</dc:creator>
                  <pubDate>Sat, 18 Jul 2026 11:00:00 GMT</pubDate>
                  <content:encoded><![CDATA[<p>Read <a href="images/full">more</a><script>bad()</script></p>]]></content:encoded>
                </item>
                <item><guid>post-1</guid><title>First</title><pubDate>Sat, 18 Jul 2026 09:00:00 GMT</pubDate></item>
                <item />
              </channel>
            </rss>`);

        expect(feed.metadata).toEqual({
            title: 'Example & News',
            siteUrl: 'https://feeds.example.com/home',
            faviconUrl: 'https://feeds.example.com/path/icons/favicon.png',
            description: 'Updates',
            sourceUpdatedAt: Date.parse('2026-07-18T10:00:00Z'),
        });
        expect(feed.entries).toHaveLength(2);
        const second = feed.entries.find(
            (entry) => entry.sourceId === 'post-2',
        );
        expect(second).toMatchObject({
            sourceIdentity: 'id:post-2',
            sourceId: 'post-2',
            title: 'Second',
            url: 'https://feeds.example.com/posts/2',
            author: 'Alice',
            publishedAt: Date.parse('2026-07-18T11:00:00Z'),
            sourceUpdatedAt: null,
            contentStatus: 'stored',
            contentHtml:
                '<p>Read <a href="https://feeds.example.com/path/images/full">more</a></p>',
        });
        expect(second?.contentEncodedSize).toBe(
            new TextEncoder().encode(second?.contentHtml ?? '').byteLength,
        );
        expect(second?.deduplicationKey).toHaveLength(32);
    });

    it('parses and bounds RSS refresh TTL hints', async () => {
        const hinted = await parse(`<rss><channel>
            <title>Hinted</title><ttl>120</ttl>
        </channel></rss>`);
        const bounded = await parse(`<rss><channel>
            <title>Bounded</title><ttl>999999</ttl>
        </channel></rss>`);
        const invalid = await parse(`<rss><channel>
            <title>Invalid</title><ttl>1e2</ttl>
        </channel></rss>`);

        expect(hinted.metadata.refreshIntervalMs).toBe(2 * 60 * 60_000);
        expect(bounded.metadata.refreshIntervalMs).toBe(24 * 60 * 60_000);
        expect(invalid.metadata).not.toHaveProperty('refreshIntervalMs');
    });

    it('decodes RSS title entities once and skips future entries', async () => {
        const feed = await parse(`<rss><channel>
            <title>Here&#8217;s &amp; RSS &amp;amp; &amp;mdash;</title>
            <item>
              <guid>present</guid>
              <title>Here&#x2019;s &amp; present &amp;amp; &amp;lt;b&amp;gt;</title>
              <pubDate>2026-07-18T12:00:00Z</pubDate>
            </item>
            <item>
              <guid>future</guid>
              <title>Future RSS</title>
              <pubDate>2026-07-18T12:00:00.001Z</pubDate>
            </item>
        </channel></rss>`);

        expect(feed.metadata.title).toBe('Here’s & RSS & —');
        expect(feed.entries).toHaveLength(1);
        expect(feed.entries[0]).toMatchObject({
            sourceId: 'present',
            title: 'Here’s & present & <b>',
            publishedAt: fetchedAt,
        });
    });

    it('normalizes Atom scalar entries, links, authors, and updated dates', async () => {
        const feed = await parse(`<feed xmlns="http://www.w3.org/2005/Atom">
            <title>Atom Feed</title>
            <link rel="self" href="feed.xml"/>
            <link rel="alternate" href="/site"/>
            <icon>/assets/icon.png</icon>
            <updated>2026-07-18T10:00:00Z</updated>
            <entry>
              <id>tag:example.com,2026:1</id>
              <title>Atom entry</title>
              <link href="article/1"/>
              <author><name>Bob</name></author>
              <published>2026-07-18T08:00:00Z</published>
              <updated>2026-07-18T09:00:00Z</updated>
              <content type="html">&lt;p&gt;Atom body&lt;/p&gt;</content>
            </entry>
        </feed>`);

        expect(feed.metadata).toMatchObject({
            siteUrl: 'https://feeds.example.com/site',
            faviconUrl: 'https://feeds.example.com/assets/icon.png',
        });
        expect(feed.entries).toHaveLength(1);
        expect(feed.entries[0]).toMatchObject({
            sourceIdentity: 'id:tag:example.com,2026:1',
            url: 'https://feeds.example.com/path/article/1',
            author: 'Bob',
            publishedAt: Date.parse('2026-07-18T08:00:00Z'),
            sourceUpdatedAt: Date.parse('2026-07-18T09:00:00Z'),
            contentHtml: '<p>Atom body</p>',
        });
    });

    it('preserves mixed XHTML markup in source order', async () => {
        const feed = await parse(`<feed xmlns="http://www.w3.org/2005/Atom">
            <title>Mixed content</title>
            <entry>
              <id>mixed-content</id>
              <title>Mixed content entry</title>
              <updated>2026-07-18T11:00:00Z</updated>
              <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Intro &amp; <em>first</em>.</p><h2>Steps</h2><p>Before the list.</p><ol><li>One</li><li>Two</li></ol><p>After the list.</p></div></content>
            </entry>
        </feed>`);

        expect(feed.entries[0]?.contentHtml).toBe(
            '<div><p>Intro &amp; <em>first</em>.</p><h2>Steps</h2><p>Before the list.</p><ol><li>One</li><li>Two</li></ol><p>After the list.</p></div>',
        );
    });

    it('keeps Atom text literal and XHTML entities escaped', async () => {
        const feed = await parse(`<feed xmlns="http://www.w3.org/2005/Atom">
            <title>Content types</title>
            <entry>
              <id>text</id>
              <title>Text</title>
              <updated>2026-07-18T11:00:00Z</updated>
              <content type="text">Use &lt;b&gt; for bold &amp;amp; more</content>
            </entry>
            <entry>
              <id>xhtml</id>
              <title>XHTML</title>
              <updated>2026-07-18T10:00:00Z</updated>
              <summary type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Type &lt;script&gt; &amp; <b>bold</b><![CDATA[ <i>raw</i>]]></p></div></summary>
            </entry>
        </feed>`);

        expect(
            Object.fromEntries(
                feed.entries.map((entry) => [
                    entry.sourceId,
                    entry.contentHtml,
                ]),
            ),
        ).toEqual({
            text: 'Use &lt;b> for bold &amp;amp; more',
            xhtml: '<div><p>Type &lt;script> &amp; <b>bold</b> &lt;i>raw&lt;/i></p></div>',
        });
    });

    it('decodes Atom title entities once and skips future updated entries', async () => {
        const feed = await parse(`<feed xmlns="http://www.w3.org/2005/Atom">
            <title>Here&#8217;s &amp; Atom &amp;amp; &amp;mdash;</title>
            <entry>
              <id>present</id>
              <title>Here&#x2019;s &amp; present &amp;amp;</title>
              <updated>2026-07-18T11:00:00Z</updated>
            </entry>
            <entry>
              <id>future</id>
              <title>Future Atom</title>
              <updated>2026-07-18T12:00:00.001Z</updated>
            </entry>
        </feed>`);

        expect(feed.metadata.title).toBe('Here’s & Atom & —');
        expect(feed.entries).toHaveLength(1);
        expect(feed.entries[0]).toMatchObject({
            sourceId: 'present',
            title: 'Here’s & present &',
            publishedAt: Date.parse('2026-07-18T11:00:00Z'),
        });
    });

    it('marks fallback values as omitted for sparse repeated entries', async () => {
        const feed = await parse(`<rss><channel>
            <title>Sparse feed</title>
            <lastBuildDate>Sat, 18 Jul 2026 10:00:00 GMT</lastBuildDate>
            <item><guid>sparse-entry</guid></item>
        </channel></rss>`);

        expect(feed.entries).toHaveLength(1);
        expect(feed.entries[0]).toMatchObject({
            sourceIdentity: 'id:sparse-entry',
            title: 'Untitled',
            url: null,
            author: null,
            publishedAt: fetchedAt,
            sourceUpdatedAt: null,
            contentStatus: 'empty',
            updateMask: {
                title: false,
                url: false,
                author: false,
                publishedAt: false,
                sourceUpdatedAt: false,
                content: false,
            },
        });
    });

    it('normalizes RSS 1 RDF namespaced feeds', async () => {
        const feed =
            await parse(`<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
            <channel rdf:about="https://feeds.example.com/rdf"><title>RDF Feed</title><link>/</link><description>RDF updates</description></channel>
            <item rdf:about="https://feeds.example.com/rdf/1"><title>RDF entry</title><link>/rdf/1</link><dc:date>2026-07-17T12:00:00Z</dc:date><description><![CDATA[<b>Body</b>]]></description></item>
        </rdf:RDF>`);

        expect(feed.metadata.title).toBe('RDF Feed');
        expect(feed.entries[0]).toMatchObject({
            sourceIdentity: 'id:https://feeds.example.com/rdf/1',
            publishedAt: Date.parse('2026-07-17T12:00:00Z'),
            contentHtml: '<b>Body</b>',
        });
    });

    it('parses bounded feeds with many built-in entity references', async () => {
        const description = '&amp;'.repeat(50_000);
        const feed = await parse(`<rss><channel>
            <title>Entity-heavy feed</title>
            <description>${description}</description>
            <item><guid>one</guid><title>One</title></item>
        </channel></rss>`);

        expect(feed.metadata.title).toBe('Entity-heavy feed');
        expect(feed.metadata.description).toBe('&'.repeat(4_000));
        expect(feed.entries).toHaveLength(1);
    });

    it('allows inert HTML declarations inside CDATA content', async () => {
        const feed = await parse(`<rss><channel><title>HTML source</title><item>
            <guid>one</guid><title>One</title>
            <description><![CDATA[<!DOCTYPE html><html><body><p>Safe</p></body></html>]]></description>
        </item></channel></rss>`);

        expect(feed.entries[0]?.contentHtml).toBe('<p>Safe</p>');
    });

    it('rejects DTD and external entity declarations before parsing', async () => {
        await expect(
            parse(
                `<!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss><channel><title>&xxe;</title></channel></rss>`,
            ),
        ).rejects.toMatchObject({
            _tag: 'FeedParseError',
            reason: 'forbidden_declaration',
        });
    });

    it('classifies malformed and unsupported documents as terminal parse errors', async () => {
        for (const [xml, reason] of [
            ['<rss><channel>', 'malformed_xml'],
            ['<html><body>not a feed</body></html>', 'html_page'],
            ['<!doctype html><title>Just a moment...</title>', 'html_page'],
            [
                '<?xml version="1.0"?><catalog><item/></catalog>',
                'unsupported_feed',
            ],
        ] as const) {
            try {
                await parse(xml);
                throw new Error('Expected parse rejection');
            } catch (error) {
                expect(error).toBeInstanceOf(FeedParseError);
                expect(error).toMatchObject({ reason, retryable: false });
            }
        }
    });
});
