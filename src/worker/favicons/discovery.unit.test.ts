import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { FaviconAssetCandidateError } from './assets';
import {
    discoverFaviconLinks,
    type FaviconTarget,
    selectFavicon,
} from './discovery';

const bytes = (value: string) => new TextEncoder().encode(value);
const HASH = 'e'.repeat(64);
const target: FaviconTarget = {
    feedUrl: 'https://example.test/feed.xml',
    siteUrl: 'https://example.test/',
    feedFaviconUrl: null,
    faviconUrl: null,
    faviconAssetHash: null,
    faviconIsDark: null,
};
/** A store that accepts every image as `hash` with the given darkness. */
const storing = (isDark: boolean | null = false, hash = HASH) =>
    vi.fn((_bytes: Uint8Array) => Effect.succeed({ hash, isDark }));
const select = (
    fetch: typeof globalThis.fetch,
    store: Parameters<typeof selectFavicon>[1]['store'] = storing(),
    current: FaviconTarget = target,
) => Effect.runPromise(selectFavicon(current, { fetch, store }));
const html = (body: string) =>
    new Response(body, { headers: { 'content-type': 'text/html' } });
const png = (values: readonly number[]) =>
    new Response(new Uint8Array(values), {
        headers: { 'content-type': 'image/png' },
    });

describe('favicon discovery', () => {
    it('ranks safe HTML icon candidates including SVG and ignores private targets', () => {
        const links = discoverFaviconLinks(
            bytes(`<head>
                <link rel="apple-touch-icon" sizes="180x180" href="/apple.png">
                <link rel="icon" sizes="32x32" type="image/png" href="/best.png">
                <link rel="icon" type="image/svg+xml" href="/vector.svg">
                <link rel="icon" href="http://127.0.0.1/private.png">
            </head>`),
            new URL('https://example.test/articles'),
        );

        expect(links.map(({ href }) => href)).toEqual([
            'https://example.test/best.png',
            'https://example.test/vector.svg',
            'https://example.test/apple.png',
        ]);
    });

    it('discovers, probes, and stores the first valid image', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                html(
                    '<link rel="icon" type="image/png" sizes="32x32" href="/icon.png">',
                ),
            )
            .mockResolvedValueOnce(png([1, 2, 3]));
        const store = storing(true);

        await expect(select(fetchMock, store)).resolves.toEqual({
            faviconUrl: 'https://example.test/icon.png',
            faviconAssetHash: HASH,
            faviconIsDark: true,
        });
        expect(store).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]));
        expect(fetchMock).toHaveBeenNthCalledWith(
            1,
            new URL('https://example.test/'),
            expect.objectContaining({ redirect: 'manual' }),
        );
    });

    it('tries the advertised favicon before the previous selected source', async () => {
        const current = {
            ...target,
            feedFaviconUrl: 'https://feed-icons.example.test/advertised.png',
            faviconUrl: 'https://selected-icons.example.test/previous.png',
            faviconAssetHash: 'a'.repeat(64),
        };
        const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
            const url = input instanceof URL ? input.href : String(input);
            if (url === current.siteUrl) return html('<html></html>');
            if (url === current.feedFaviconUrl) return png([1, 2, 3]);
            if (url === current.faviconUrl) {
                throw new Error('selected fallback should not be fetched');
            }
            return new Response('missing', { status: 404 });
        });

        await expect(
            select(fetchMock, storing(false), current),
        ).resolves.toEqual({
            faviconUrl: current.feedFaviconUrl,
            faviconAssetHash: HASH,
            faviconIsDark: false,
        });
    });

    it('reads a bounded head from pages larger than the HTML limit', async () => {
        const page = `<html><head>
            <link rel="icon" type="image/png" sizes="32x32" href="/declared.png">
            </head><body>${'x'.repeat(2 * 1024 * 1024)}</body></html>`;
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                new Response(page, {
                    headers: {
                        'content-length': String(bytes(page).byteLength),
                        'content-type': 'text/html',
                    },
                }),
            )
            .mockResolvedValueOnce(png([1, 2, 3]));

        await expect(select(fetchMock)).resolves.toMatchObject({
            faviconUrl: 'https://example.test/declared.png',
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('fails without a new favicon when storing it fails', async () => {
        const current = {
            ...target,
            faviconUrl: 'https://example.test/current.png',
            faviconAssetHash: 'b'.repeat(64),
            faviconIsDark: true,
        };
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                html('<link rel="icon" href="/replacement.png">'),
            )
            .mockResolvedValueOnce(png([4, 5, 6]));
        const store = vi.fn(() =>
            Effect.fail(
                new FaviconAssetCandidateError({
                    stage: 'transform',
                    retryable: true,
                }),
            ),
        );

        await expect(select(fetchMock, store, current)).rejects.toMatchObject({
            _tag: 'FaviconDiscoveryError',
        });
    });

    it('preserves the current icon when every probe is inconclusive', async () => {
        const current = {
            ...target,
            faviconUrl: 'https://example.test/current.png',
            faviconIsDark: true,
        };
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(html('<html></html>'))
            .mockResolvedValue(new Response('missing', { status: 404 }));

        await expect(select(fetchMock, storing(), current)).resolves.toEqual({
            faviconUrl: current.faviconUrl,
            faviconAssetHash: null,
            faviconIsDark: true,
        });
    });

    it('keeps light darkness and clears stale darkness for unknown new icons', async () => {
        for (const [isDark, expected] of [
            [false, false],
            [null, null],
        ] as const) {
            const current = {
                ...target,
                faviconUrl: 'https://example.test/old.png',
                faviconIsDark: true,
            };
            const fetchMock = vi
                .fn()
                .mockResolvedValueOnce(
                    html('<link rel="icon" href="/replacement.png">'),
                )
                .mockResolvedValueOnce(png([4, 5, 6]));

            await expect(
                select(fetchMock, storing(isDark), current),
            ).resolves.toEqual({
                faviconUrl: 'https://example.test/replacement.png',
                faviconAssetHash: HASH,
                faviconIsDark: expected,
            });
        }
    });

    it('preserves known darkness when the same URL has none', async () => {
        const current = {
            ...target,
            faviconUrl: 'https://example.test/current.png',
            faviconIsDark: true,
        };
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                html('<link rel="icon" href="/current.png">'),
            )
            .mockResolvedValueOnce(png([7, 8, 9]));

        await expect(
            select(fetchMock, storing(null), current),
        ).resolves.toEqual({
            faviconUrl: current.faviconUrl,
            faviconAssetHash: HASH,
            faviconIsDark: true,
        });
    });

    it('records a completed check when every bounded candidate fails', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(html('<html></html>'))
            .mockResolvedValue(new Response('missing', { status: 404 }));

        await expect(select(fetchMock)).resolves.toEqual({
            faviconUrl: null,
            faviconAssetHash: null,
            faviconIsDark: null,
        });
        expect(fetchMock).toHaveBeenCalledTimes(8);
    });

    it('retries a transient HTML outage when fallback images are missing', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
            .mockResolvedValue(new Response('missing', { status: 404 }));

        await expect(select(fetchMock)).rejects.toMatchObject({
            _tag: 'FaviconDiscoveryError',
        });
        expect(fetchMock).toHaveBeenCalledTimes(8);
    });

    it('continues after one candidate cannot be normalized', async () => {
        const store = vi
            .fn()
            .mockReturnValueOnce(
                Effect.fail(
                    new FaviconAssetCandidateError({
                        stage: 'source',
                        retryable: false,
                    }),
                ),
            )
            .mockReturnValueOnce(
                Effect.succeed({ hash: 'c'.repeat(64), isDark: false }),
            );
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                html(`<link rel="icon" href="/first.ico">
                    <link rel="icon" href="/second.png">`),
            )
            .mockResolvedValueOnce(
                new Response(new Uint8Array([0, 0, 1, 0]), {
                    headers: { 'content-type': 'image/x-icon' },
                }),
            )
            .mockResolvedValueOnce(png([137, 80, 78, 71]));

        await expect(select(fetchMock, store)).resolves.toEqual({
            faviconUrl: 'https://example.test/second.png',
            faviconAssetHash: 'c'.repeat(64),
            faviconIsDark: false,
        });
        expect(store).toHaveBeenCalledTimes(2);
    });

    it('discovers icons from the canonical root when site metadata is not HTML', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                new Response('<rss />', {
                    headers: { 'content-type': 'application/xml' },
                }),
            )
            .mockResolvedValueOnce(html('<link rel="icon" href="/root.png">'))
            .mockResolvedValueOnce(png([1, 2, 3]));

        await expect(
            select(fetchMock, storing(false), {
                ...target,
                siteUrl: 'https://example.test/feed.xml',
            }),
        ).resolves.toEqual({
            faviconUrl: 'https://example.test/root.png',
            faviconAssetHash: HASH,
            faviconIsDark: false,
        });
    });

    it('accepts bounded inline favicon data without another fetch', async () => {
        const store = storing(true, 'd'.repeat(64));
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                html('<link rel="icon" href="data:image/png;base64,AQID">'),
            );

        await expect(select(fetchMock, store)).resolves.toEqual({
            faviconUrl: null,
            faviconAssetHash: 'd'.repeat(64),
            faviconIsDark: true,
        });
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(store).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]));
    });

    it('discovers bounded web manifest icons', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                html('<link rel="manifest" href="/manifest.json">'),
            )
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ icons: [{ src: '/app.png' }] }), {
                    headers: { 'content-type': 'application/manifest+json' },
                }),
            )
            .mockResolvedValueOnce(png([1, 2, 3]));

        await expect(select(fetchMock)).resolves.toMatchObject({
            faviconUrl: 'https://example.test/app.png',
        });
    });

    it('retries when every image candidate has a transient failure', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(html('<html></html>'))
            .mockResolvedValue(new Response('unavailable', { status: 503 }));

        await expect(select(fetchMock)).rejects.toMatchObject({
            _tag: 'FaviconDiscoveryError',
        });
        expect(fetchMock).toHaveBeenCalledTimes(8);
    });
});
