import { describe, expect, it, vi } from 'vitest';

import {
    FAVICON_ASSET_CACHE_CONTROL,
    faviconAssetPath,
    feedFaviconUrl,
    normalizeFavicon,
} from './assets';

const bytes = (values: ArrayLike<number>): ArrayBuffer =>
    Uint8Array.from(values).buffer;
const supportedSource = Uint8Array.from([0xff, 0xd8, 0xff]);
const exactPng = Uint8Array.from(
    atob(
        'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMCIQmcg0gBg3E/Ornb6kEhAQEBAQEBAQEBAQEBAQSAceDev8iF5+nkAAAAAASUVORK5CYII=',
    ),
    (character) => character.charCodeAt(0),
);
const normalizedPng = Uint8Array.from(
    atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    ),
    (character) => character.charCodeAt(0),
);

const makeImages = (outputBytes = normalizedPng) => {
    const output = vi.fn(async () => ({
        response: () =>
            new Response(bytes(outputBytes), {
                headers: {
                    'content-length': String(outputBytes.byteLength),
                    'content-type': 'image/png',
                },
            }),
    }));
    const transform = vi.fn(() => ({ output }));
    const input = vi.fn(() => ({ transform }));
    return {
        images: { input } as unknown as ImagesBinding,
        input,
        transform,
        output,
    };
};

describe('favicon assets', () => {
    it('builds only versioned same-origin content-addressed paths', () => {
        const hash = 'a'.repeat(64);
        expect(faviconAssetPath(hash)).toBe(
            `/api/public/favicons/v1/${hash}.png`,
        );
        expect(() => faviconAssetPath('../not-a-hash')).toThrow();
    });

    it('uses immutable assets and the legacy proxy only during backfill', () => {
        const hash = 'b'.repeat(64);
        expect(
            feedFaviconUrl({
                feedId: 7,
                upstreamUrl: 'https://publisher.example/icon.ico',
                assetHash: hash,
            }),
        ).toBe(`/api/public/favicons/v1/${hash}.png`);
        expect(
            feedFaviconUrl({
                feedId: 7,
                upstreamUrl: 'https://publisher.example/icon.ico',
                assetHash: null,
            }),
        ).toBe('/api/images/feeds/7/small');
        expect(
            feedFaviconUrl({
                feedId: 7,
                upstreamUrl: null,
                assetHash: null,
            }),
        ).toBeNull();
        expect(FAVICON_ASSET_CACHE_CONTROL).toBe(
            'public, max-age=31536000, immutable',
        );
    });

    it('normalizes once to a PNG with its darkness', async () => {
        const images = makeImages();

        await expect(
            normalizeFavicon(images.images, supportedSource),
        ).resolves.toEqual({
            asset: { bytes: normalizedPng, contentType: 'image/png' },
            isDark: true,
        });
        expect(images.transform).toHaveBeenCalledWith({
            width: 32,
            height: 32,
            fit: 'cover',
        });
        expect(images.output).toHaveBeenCalledWith({
            format: 'image/png',
            anim: false,
        });
    });

    it('keeps a validated 32x32 PNG without a redundant transform', async () => {
        const images = makeImages();

        const { asset } = await normalizeFavicon(images.images, exactPng);

        expect(images.input).not.toHaveBeenCalled();
        expect(asset).toEqual({ bytes: exactPng, contentType: 'image/png' });
    });

    it('rejects a PNG with no visible pixel', async () => {
        // The favicon alistapart.com served once normalized to this image.
        const transparentPng = Uint8Array.from(
            atob(
                'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAACXBIWXMAAAsSAAALEgHS3X78AAAAGklEQVRYhe3BAQEAAACCIP+vbkhAAQAAAO8GECAAAUcBoIgAAAAASUVORK5CYII=',
            ),
            (character) => character.charCodeAt(0),
        );
        await expect(
            normalizeFavicon(makeImages().images, transparentPng),
        ).rejects.toMatchObject({
            _tag: 'FaviconAssetCandidateError',
            stage: 'output',
        });
        await expect(
            normalizeFavicon(
                makeImages(transparentPng).images,
                supportedSource,
            ),
        ).rejects.toMatchObject({
            _tag: 'FaviconAssetCandidateError',
            stage: 'output',
        });
    });

    it('sanitizes SVGs without rasterizing them', async () => {
        const images = makeImages();
        const source = new TextEncoder().encode(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><metadata>remove me</metadata><path style="fill:#123" d="M0 0h32v32H0z"/></svg>',
        );

        const { asset, isDark } = await normalizeFavicon(images.images, source);

        expect(isDark).toBeNull();
        expect(images.input).not.toHaveBeenCalled();
        expect(asset.contentType).toBe('image/svg+xml');
        expect(new TextDecoder().decode(asset.bytes)).toBe(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path style="fill:#123" d="M0 0h32v32H0z"/></svg>',
        );
    });

    it('fails closed for invalid or oversized Images output', async () => {
        const wrongMime = makeImages();
        wrongMime.output.mockResolvedValueOnce({
            response: () =>
                new Response(bytes([1]), {
                    headers: { 'content-type': 'image/svg+xml' },
                }),
        });
        await expect(
            normalizeFavicon(wrongMime.images, supportedSource),
        ).rejects.toMatchObject({
            _tag: 'FaviconAssetCandidateError',
            stage: 'output',
        });

        const oversized = makeImages(new Uint8Array(64 * 1024 + 1));
        await expect(
            normalizeFavicon(oversized.images, supportedSource),
        ).rejects.toMatchObject({
            _tag: 'FaviconAssetCandidateError',
            stage: 'output',
        });
    });
});
