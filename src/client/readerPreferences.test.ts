import { describe, expect, it } from 'vitest';

import {
    DEFAULT_ARTICLE_TEXT,
    DEFAULT_FEED_LIST_DENSITY,
    parseArticleTextSettings,
    parseFeedListDensity,
} from './readerPreferences';

describe('feed list density preference', () => {
    it.each(['compact', 'comfortable', 'spacious'] as const)(
        'accepts %s',
        (density) => {
            expect(parseFeedListDensity(density)).toBe(density);
        },
    );

    it.each([undefined, '', 'dense', '"compact"'])(
        'uses the default for invalid stored value %s',
        (value) => {
            expect(parseFeedListDensity(value)).toBe(DEFAULT_FEED_LIST_DENSITY);
        },
    );
});

describe('parseArticleTextSettings', () => {
    it('keeps valid fields and defaults the rest', () => {
        expect(
            parseArticleTextSettings(
                JSON.stringify({ typeface: 'serif', size: 'huge' }),
            ),
        ).toEqual({ typeface: 'serif', size: 'medium', width: 'medium' });
    });

    it('falls back to the defaults for missing or broken values', () => {
        expect(parseArticleTextSettings(undefined)).toEqual(
            DEFAULT_ARTICLE_TEXT,
        );
        expect(parseArticleTextSettings('{not json')).toEqual(
            DEFAULT_ARTICLE_TEXT,
        );
        expect(parseArticleTextSettings('null')).toEqual(DEFAULT_ARTICLE_TEXT);
    });
});
