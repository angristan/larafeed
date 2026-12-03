import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { FeedFavicon, feedInitial } from './FeedFavicon';

const render = (src: string | null, isDark: boolean | null) =>
    renderToStaticMarkup(
        <FeedFavicon isDark={isDark} name="Dithered Notes" src={src} />,
    );

describe('FeedFavicon', () => {
    it('renders unknown darkness neutrally and marks only dark icons', () => {
        const icon = '/api/images/feeds/1/small';
        expect(render(icon, null)).toBe(render(icon, false));
        expect(render(icon, true)).toContain('data-dark');
        expect(render(icon, false)).not.toContain('data-dark');
    });

    it('shows the feed initial instead of a generic icon when there is no image', () => {
        const markup = render(null, true);
        expect(markup).toMatch(/data-fallback="true"[^>]*>D<\/span>$/u);
        expect(markup).not.toContain('<img');
        expect(markup).not.toContain('data-dark');
    });

    it('picks the first letter or digit of the name', () => {
        expect(feedInitial('the Verge')).toBe('T');
        expect(feedInitial('“42” things')).toBe('4');
        expect(feedInitial('—')).toBe('#');
    });
});
