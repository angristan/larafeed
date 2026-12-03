import { Effect } from 'effect';

import { InvariantError } from '../errors';
import { sanitizeArticleHtml, sanitizeSummaryHtml } from '../feeds/sanitize';
import { SummaryProviderError } from './errors';
import type { SummaryProvider } from './provider';

/*
 * Turns an article into the prompt input and the model output into stored
 * HTML. Shared by entry summaries and full-article summaries.
 */

export const SUMMARY_MAX_ARTICLE_BYTES = 50_000;
export const SUMMARY_MAX_TITLE_BYTES = 1_000;
export const SUMMARY_MAX_HTML_BYTES = 32_000;
export const SUMMARY_EMPTY_CONTENT_HTML = 'No content available to summarize.';

const utf8 = new TextEncoder();
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

export const truncateUtf8 = (value: string, maximumBytes: number): string => {
    const encoded = utf8.encode(value);
    if (encoded.byteLength <= maximumBytes) return value;

    let end = maximumBytes;
    while (end > 0) {
        try {
            return strictUtf8.decode(encoded.subarray(0, end));
        } catch {
            end -= 1;
        }
    }
    return '';
};

const NAMED_ENTITIES = new Map([
    ['amp', '&'],
    ['lt', '<'],
    ['gt', '>'],
    ['quot', '"'],
    ['apos', "'"],
    ['nbsp', ' '],
]);

const fromCodePoint = (codePoint: number): string =>
    codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '\ufffd';

const decodeEntities = (value: string): string =>
    value.replace(
        /&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/giu,
        (
            match,
            decimal: string | undefined,
            hex: string | undefined,
            name: string | undefined,
        ) => {
            if (decimal !== undefined) {
                return fromCodePoint(Number.parseInt(decimal, 10));
            }
            if (hex !== undefined)
                return fromCodePoint(Number.parseInt(hex, 16));
            return NAMED_ENTITIES.get(name?.toLowerCase() ?? '') ?? match;
        },
    );

const articleBaseUrl = (url: string | null): URL => {
    try {
        const parsed = new URL(url ?? 'https://larafeed.invalid/');
        return parsed.protocol === 'http:' || parsed.protocol === 'https:'
            ? parsed
            : new URL('https://larafeed.invalid/');
    } catch {
        return new URL('https://larafeed.invalid/');
    }
};

/** The article's sanitized text, one paragraph per line. */
export const articleText = (html: string, url: string | null): string => {
    const sanitized = sanitizeArticleHtml(html, articleBaseUrl(url));
    return decodeEntities(
        sanitized
            .replace(/<br\s*>/giu, '\n')
            .replace(/<\/(?:p|div|li|blockquote|h[1-6]|tr)>/giu, '\n')
            .replace(/<[^>]*>/gu, ' '),
    )
        .replace(/[\t\f\v ]+/gu, ' ')
        .replace(/ *\n */gu, '\n')
        .replace(/\n{3,}/gu, '\n\n')
        .trim();
};

export const providerHtml = (value: string): string =>
    sanitizeSummaryHtml(
        value
            .trim()
            .replace(/^```(?:html)?\s*/iu, '')
            .replace(/\s*```$/u, ''),
    );

/**
 * Generates the summary HTML of an article. An article without text gets a
 * fixed note instead of a model call.
 */
export const summarizeArticle = (
    provider: SummaryProvider | undefined,
    article: {
        readonly title: string;
        readonly html: string | null;
        readonly url: string | null;
    },
    operation: string,
): Effect.Effect<string, SummaryProviderError | InvariantError> =>
    Effect.gen(function* () {
        const text =
            article.html === null
                ? ''
                : truncateUtf8(
                      articleText(article.html, article.url),
                      SUMMARY_MAX_ARTICLE_BYTES,
                  );
        if (text.length === 0) return SUMMARY_EMPTY_CONTENT_HTML;
        if (provider === undefined) {
            return yield* new InvariantError({ operation });
        }
        const generated = yield* provider.generate({
            title: truncateUtf8(
                article.title.trim() || 'Untitled article',
                SUMMARY_MAX_TITLE_BYTES,
            ),
            articleText: text,
        });
        const html = providerHtml(generated);
        if (html.length === 0) {
            return yield* new SummaryProviderError({
                kind: 'invalid_response',
            });
        }
        if (utf8.encode(html).byteLength > SUMMARY_MAX_HTML_BYTES) {
            return yield* new SummaryProviderError({
                kind: 'output_too_large',
            });
        }
        return html;
    });
