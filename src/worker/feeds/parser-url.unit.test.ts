import { describe, expect, it } from 'vitest';

import { resolveHttpUrl } from './parser-url';

const baseUrl = new URL('https://feeds.example.com/path/feed.xml');

describe('feed URL resolution', () => {
    it('resolves relative links against the feed URL', () => {
        expect(resolveHttpUrl('../posts/1', baseUrl)).toBe(
            'https://feeds.example.com/posts/1',
        );
        expect(resolveHttpUrl('http://other.example/a', baseUrl)).toBe(
            'http://other.example/a',
        );
    });

    it.each([
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'mailto:editor@example.com',
        'ftp://files.example.com/a',
        'https://user:secret@example.com/a',
        'https://user@example.com/a',
        'http://[invalid',
    ])('rejects %s', (value) => {
        expect(resolveHttpUrl(value, baseUrl)).toBeNull();
    });

    it('rejects missing and oversized values', () => {
        expect(resolveHttpUrl(undefined, baseUrl)).toBeNull();
        expect(resolveHttpUrl(`/${'a'.repeat(8_192)}`, baseUrl)).toBeNull();
    });
});
