import { and, asc, eq, inArray, lt, notExists, sql } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { Context, Effect, Layer, Schema } from 'effect';

import { Database } from '../db/database';
import { faviconAssets, faviconSvgAssets, feeds } from '../db/schema';
import { InvariantError } from '../errors';
import { declaresAtMost, mediaType, readAtMost } from '../images/bytes';
import { spanNames, type TelemetryFailure, traceAsync } from '../observability';
import { inspectNormalizedFavicon } from './darkness';
import { FaviconSourceError, prepareFaviconSource } from './source';
import { sanitizeSvg } from './svg';

const FAVICON_SIZE = 32;
const PNG_SIGNATURE = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG = 'image/png';
const SVG = 'image/svg+xml';
const HASH_PATTERN = /^[a-f0-9]{64}$/u;

export const FAVICON_ASSET_CACHE_CONTROL =
    'public, max-age=31536000, immutable';
export const FAVICON_ASSET_MAX_BYTES = 64 * 1024;

export class FaviconAssetCandidateError extends Schema.TaggedError<FaviconAssetCandidateError>()(
    'FaviconAssetCandidateError',
    {
        stage: Schema.Literals(['source', 'sanitize', 'transform', 'output']),
        retryable: Schema.Boolean,
    },
) {}

export interface FaviconAsset {
    readonly bytes: Uint8Array;
    readonly contentType: typeof PNG | typeof SVG;
}

const candidateError = (
    stage: FaviconAssetCandidateError['stage'],
    retryable = false,
) => new FaviconAssetCandidateError({ stage, retryable });

const isPng = (bytes: Uint8Array) =>
    bytes.byteLength >= PNG_SIGNATURE.byteLength &&
    PNG_SIGNATURE.every((value, index) => bytes[index] === value);

const contentHash = async (bytes: Uint8Array): Promise<string> =>
    Array.from(
        new Uint8Array(
            await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)),
        ),
        (byte) => byte.toString(16).padStart(2, '0'),
    ).join('');

export const faviconAssetPath = (hash: string): string => {
    if (!HASH_PATTERN.test(hash))
        throw new InvariantError({ operation: 'faviconAssetPath' });
    return `/api/public/favicons/v1/${hash}.png`;
};

export const feedFaviconUrl = (input: {
    readonly feedId: number;
    readonly upstreamUrl: string | null;
    readonly assetHash: string | null;
}): string | null => {
    if (input.assetHash !== null) return faviconAssetPath(input.assetHash);
    return input.upstreamUrl === null
        ? null
        : `/api/images/feeds/${input.feedId}/small`;
};

/** The Images binding's PNG output, if it is a bounded, signed PNG. */
const readPngOutput = async (response: Response): Promise<Uint8Array> => {
    if (!response.ok || response.body === null || mediaType(response) !== PNG) {
        await response.body?.cancel();
        throw candidateError(
            'output',
            response.status === 429 || response.status >= 500,
        );
    }
    if (!declaresAtMost(response, FAVICON_ASSET_MAX_BYTES)) {
        await response.body.cancel();
        throw candidateError('output');
    }
    const bytes = await readAtMost(response.body, FAVICON_ASSET_MAX_BYTES);
    if (bytes === null || !isPng(bytes)) throw candidateError('output');
    return bytes;
};

const isExactSize = (png: Uint8Array): boolean => {
    if (png.byteLength < 24) return false;
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    return (
        view.getUint32(16) === FAVICON_SIZE &&
        view.getUint32(20) === FAVICON_SIZE
    );
};

const sanitized = async (svg: Uint8Array): Promise<Uint8Array> => {
    try {
        return await sanitizeSvg(svg);
    } catch (cause) {
        throw candidateError(
            'sanitize',
            !(cause instanceof FaviconSourceError),
        );
    }
};

const resized = async (
    images: ImagesBinding,
    source: Uint8Array,
): Promise<Uint8Array> => {
    let output: ImageTransformationResult;
    try {
        const stream = new Response(new Uint8Array(source)).body;
        if (stream === null) throw candidateError('source');
        output = await images
            .input(stream)
            .transform({
                width: FAVICON_SIZE,
                height: FAVICON_SIZE,
                fit: 'cover',
            })
            .output({ format: PNG, anim: false });
    } catch (cause) {
        if (cause instanceof FaviconAssetCandidateError) throw cause;
        throw candidateError('transform', true);
    }
    return readPngOutput(output.response());
};

/**
 * Turns a fetched favicon into the stored form: a sanitized SVG, or a 32×32
 * PNG with its darkness. An exact 32×32 PNG skips the Images binding.
 */
export const normalizeFavicon = (images: ImagesBinding, source: Uint8Array) =>
    traceAsync(
        spanNames.faviconAssetPersist,
        { 'app.favicon.source_bytes': source.byteLength },
        async (span) => {
            let prepared: Awaited<ReturnType<typeof prepareFaviconSource>>;
            try {
                prepared = await prepareFaviconSource(source);
            } catch (cause) {
                throw candidateError(
                    'source',
                    !(cause instanceof FaviconSourceError),
                );
            }
            span.setAttribute('app.favicon.source_kind', prepared.kind);

            if (prepared.kind === 'svg') {
                const bytes = await sanitized(prepared.bytes);
                span.setAttribute('app.favicon.sanitized', true);
                span.setAttribute('app.favicon.transformed', false);
                span.setAttribute(
                    'app.favicon.normalized_bytes',
                    bytes.byteLength,
                );
                const asset: FaviconAsset = { bytes, contentType: SVG };
                return { asset, isDark: null };
            }

            let bytes = prepared.bytes;
            let inspection =
                prepared.kind === 'png' && isExactSize(bytes)
                    ? await inspectNormalizedFavicon(bytes)
                    : { valid: false, isDark: null };
            span.setAttribute('app.favicon.transformed', !inspection.valid);
            if (!inspection.valid) {
                bytes = await resized(images, prepared.bytes);
                inspection = await inspectNormalizedFavicon(bytes);
            }
            // A PNG with no visible pixel is the only one without a darkness
            // reading. It would render as an empty square, so let the next
            // candidate or the letter fallback win.
            if (!inspection.valid || inspection.isDark === null)
                throw candidateError('output');
            span.setAttribute('app.favicon.normalized_bytes', bytes.byteLength);
            const asset: FaviconAsset = { bytes, contentType: PNG };
            return { asset, isDark: inspection.isDark };
        },
        assetFailure,
    );

function assetFailure(cause: unknown): TelemetryFailure {
    if (cause instanceof FaviconAssetCandidateError)
        return {
            errorClass: cause._tag,
            stage: cause.stage,
            retryable: cause.retryable,
        };
    return { errorClass: 'Unknown', stage: 'unknown', retryable: true };
}

/** A stored asset must be what the store would write for its hash. */
const isValidAsset = async (asset: FaviconAsset, hash: string) => {
    const { bytes, contentType } = asset;
    if (bytes.byteLength === 0 || bytes.byteLength > FAVICON_ASSET_MAX_BYTES)
        return false;
    if (contentType === PNG ? !isPng(bytes) : !(await isSanitized(bytes)))
        return false;
    return (await contentHash(bytes)) === hash;
};

const isSanitized = async (svg: Uint8Array) => {
    try {
        const again = await sanitizeSvg(svg);
        return (
            again.byteLength === svg.byteLength &&
            again.every((byte, index) => byte === svg[index])
        );
    } catch {
        return false;
    }
};

/** D1 hands blobs back as an array of byte values or a buffer. */
const blobBytes = (value: unknown): Uint8Array | null => {
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value))
        return new Uint8Array(
            value.buffer,
            value.byteOffset,
            value.byteLength,
        ).slice();
    if (
        Array.isArray(value) &&
        value.every(
            (byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255,
        )
    )
        return Uint8Array.from(value as number[]);
    return null;
};

const make = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;
    const invariant = (operation: string) => new InvariantError({ operation });
    const unreferenced = (hash: SQLiteColumn) =>
        notExists(
            db
                .select({ one: sql`1` })
                .from(feeds)
                .where(eq(feeds.faviconAssetHash, hash)),
        );

    /** Stores the asset under its hash, once, and returns the hash. */
    const store = Effect.fn('faviconAssets.store')(function* (
        asset: FaviconAsset,
        createdAt: number,
    ) {
        const hash = yield* Effect.promise(() => contentHash(asset.bytes));
        const bytes = new Uint8Array(asset.bytes);
        yield* query(
            asset.contentType === PNG
                ? db
                      .insert(faviconAssets)
                      .values({ hash, png: bytes, createdAt })
                      .onConflictDoNothing()
                : db
                      .insert(faviconSvgAssets)
                      .values({ hash, svg: bytes, createdAt })
                      .onConflictDoNothing(),
        );
        return hash;
    });

    /** The asset with this hash, checked against it. */
    const find = Effect.fn('faviconAssets.find')(function* (hash: string) {
        const [row] = yield* query(
            db
                .select({
                    body: faviconAssets.png,
                    contentType: sql<string>`${PNG}`.as('content_type'),
                })
                .from(faviconAssets)
                .where(eq(faviconAssets.hash, hash))
                .unionAll(
                    db
                        .select({
                            body: faviconSvgAssets.svg,
                            contentType: sql<string>`${SVG}`.as('content_type'),
                        })
                        .from(faviconSvgAssets)
                        .where(eq(faviconSvgAssets.hash, hash)),
                )
                .limit(1),
        );
        if (row === undefined) return null;
        const bytes = blobBytes(row.body);
        const contentType = row.contentType;
        if (bytes === null || (contentType !== PNG && contentType !== SVG))
            return yield* invariant('faviconAssets.find');
        const asset: FaviconAsset = { bytes, contentType };
        if (!(yield* Effect.promise(() => isValidAsset(asset, hash))))
            return yield* invariant('faviconAssets.find');
        return asset;
    });

    /**
     * Deletes up to `limit` assets created before `olderThan` that no feed
     * references, oldest first. Returns how many it deleted.
     */
    const deleteOrphans = Effect.fn('faviconAssets.deleteOrphans')(function* (
        olderThan: number,
        limit: number,
    ) {
        const orphans = (
            table: typeof faviconAssets | typeof faviconSvgAssets,
            kind: string,
        ) =>
            db
                .select({
                    hash: table.hash,
                    kind: sql<string>`${kind}`.as('kind'),
                    createdAt: table.createdAt,
                })
                .from(table)
                .where(
                    and(
                        lt(table.createdAt, olderThan),
                        unreferenced(table.hash),
                    ),
                );
        const candidates = yield* query(
            orphans(faviconAssets, 'png')
                .unionAll(orphans(faviconSvgAssets, 'svg'))
                .orderBy(asc(sql`created_at`), asc(sql`hash`), asc(sql`kind`))
                .limit(limit),
        );
        const hashes = (kind: string) =>
            candidates
                .filter((row) => row.kind === kind)
                .map((row) => row.hash);
        const png = hashes('png');
        const svg = hashes('svg');
        const deletes = [
            ...(png.length === 0
                ? []
                : [
                      db
                          .delete(faviconAssets)
                          .where(
                              and(
                                  inArray(faviconAssets.hash, png),
                                  unreferenced(faviconAssets.hash),
                              ),
                          ),
                  ]),
            ...(svg.length === 0
                ? []
                : [
                      db
                          .delete(faviconSvgAssets)
                          .where(
                              and(
                                  inArray(faviconSvgAssets.hash, svg),
                                  unreferenced(faviconSvgAssets.hash),
                              ),
                          ),
                  ]),
        ];
        const [first, ...rest] = deletes;
        if (first === undefined) return 0;
        const deleted = yield* batch([first, ...rest]);
        return deleted.reduce(
            (total, result) => total + result.meta.changes,
            0,
        );
    });

    return { store, find, deleteOrphans };
});

/** Favicon assets in D1, stored by the SHA-256 hash of their bytes. */
export class FaviconAssets extends Context.Service<FaviconAssets>()(
    'larafeed/FaviconAssets',
    { make },
) {
    static readonly layer = Layer.effect(FaviconAssets, make);
}
