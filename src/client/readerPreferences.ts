import { useLocalStorage } from '@mantine/hooks';

export const FEED_LIST_DENSITY_STORAGE_KEY = 'larafeed-feed-list-density';

export const feedListDensities = [
    'compact',
    'comfortable',
    'spacious',
] as const;

export type FeedListDensity = (typeof feedListDensities)[number];

export const DEFAULT_FEED_LIST_DENSITY: FeedListDensity = 'comfortable';

export function parseFeedListDensity(
    value: string | undefined,
): FeedListDensity {
    return (
        feedListDensities.find((density) => density === value) ??
        DEFAULT_FEED_LIST_DENSITY
    );
}

export function useFeedListDensity() {
    return useLocalStorage<FeedListDensity>({
        key: FEED_LIST_DENSITY_STORAGE_KEY,
        defaultValue: DEFAULT_FEED_LIST_DENSITY,
        getInitialValueInEffect: false,
        serialize: (value) => value,
        deserialize: parseFeedListDensity,
    });
}

export const ARTICLE_TEXT_STORAGE_KEY = 'larafeed-article-text';

export const articleTypefaces = ['sans', 'serif'] as const;
export const articleTextSizes = ['small', 'medium', 'large'] as const;
export const articleWidths = ['narrow', 'medium', 'wide'] as const;

export interface ArticleTextSettings {
    readonly typeface: (typeof articleTypefaces)[number];
    readonly size: (typeof articleTextSizes)[number];
    readonly width: (typeof articleWidths)[number];
}

export const DEFAULT_ARTICLE_TEXT: ArticleTextSettings = {
    typeface: 'sans',
    size: 'medium',
    width: 'medium',
};

const pick = <Value extends string>(
    allowed: readonly Value[],
    value: unknown,
    fallback: Value,
): Value => allowed.find((option) => option === value) ?? fallback;

/** Reads stored settings, keeping each valid field and defaulting the rest. */
export function parseArticleTextSettings(
    value: string | undefined,
): ArticleTextSettings {
    let stored: Record<string, unknown> = {};
    try {
        const parsed: unknown = JSON.parse(value ?? '{}');
        if (typeof parsed === 'object' && parsed !== null) {
            stored = parsed as Record<string, unknown>;
        }
    } catch {
        // Fall back to the defaults below.
    }
    return {
        typeface: pick(
            articleTypefaces,
            stored.typeface,
            DEFAULT_ARTICLE_TEXT.typeface,
        ),
        size: pick(articleTextSizes, stored.size, DEFAULT_ARTICLE_TEXT.size),
        width: pick(articleWidths, stored.width, DEFAULT_ARTICLE_TEXT.width),
    };
}

export function useArticleTextSettings() {
    return useLocalStorage<ArticleTextSettings>({
        key: ARTICLE_TEXT_STORAGE_KEY,
        defaultValue: DEFAULT_ARTICLE_TEXT,
        getInitialValueInEffect: false,
        serialize: (value) => JSON.stringify(value),
        deserialize: parseArticleTextSettings,
    });
}
