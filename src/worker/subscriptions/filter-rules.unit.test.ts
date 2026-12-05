import { describe, expect, it } from 'vitest';

import {
    isSafeFilterPattern,
    parseStoredFilterRules,
    serializeFilterRules,
} from './filter-rules';

describe('subscription filter rules', () => {
    it('accepts safely evaluated or literal-fallback patterns within limits', () => {
        expect(isSafeFilterPattern('(a+)+')).toBe(true);
        expect(isSafeFilterPattern('(a)\\1')).toBe(true);
        expect(isSafeFilterPattern('')).toBe(false);
        expect(isSafeFilterPattern('a'.repeat(201))).toBe(false);
    });

    it('reads legacy snake-case JSON and preserves meaningful whitespace', () => {
        const rules = parseStoredFilterRules(
            JSON.stringify({
                exclude_title: ['', 'sponsor'],
                exclude_content: [' paid advert '],
                exclude_author: [],
            }),
        );

        expect(rules).toEqual({
            excludeTitle: ['sponsor'],
            excludeContent: [' paid advert '],
            excludeAuthor: [],
        });
        expect(serializeFilterRules(rules)).toBe(
            '{"exclude_title":["sponsor"],"exclude_content":[" paid advert "],"exclude_author":[]}',
        );
        expect(
            serializeFilterRules({
                excludeTitle: [],
                excludeContent: [],
                excludeAuthor: [],
            }),
        ).toBeNull();
    });
});
