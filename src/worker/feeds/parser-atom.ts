import {
    array,
    htmlFromValue,
    rawHtml,
    record,
    scalarText,
} from './parser-nodes';
import { escaped } from './parser-text';
import { resolveHttpUrl } from './parser-url';

export const atomLink = (
    value: unknown,
    baseUrl: URL,
    preferredRel: string,
): string | null => {
    const links = array(value);
    const preferred = links.find((link) => {
        const object = record(link);
        return (scalarText(object?.['@_rel']) ?? 'alternate') === preferredRel;
    });
    const selected = preferred ?? links[0];
    const object = record(selected);
    return resolveHttpUrl(
        scalarText(object?.['@_href']) ?? scalarText(selected),
        baseUrl,
    );
};

const xhtmlMarkup = (value: string): string =>
    // CDATA inside XHTML is text, but an HTML parser drops it as a comment.
    value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, (_match, text: string) =>
        escaped(text),
    );

/**
 * Atom content declares its type. `text` is plain text, so markup characters
 * stay literal. `xhtml` is already markup, so its entity references are left
 * for the HTML parser to decode once. `html` and a missing type are escaped
 * HTML. RFC 4287 reads a missing type as text, but many feeds omit it for
 * HTML.
 */
export const atomHtml = (value: unknown): string | undefined => {
    if (Array.isArray(value)) {
        const html = value.map(atomHtml).filter(Boolean).join('');
        return html === '' ? undefined : html;
    }
    const node = record(value);
    const type = scalarText(node?.['@_type'])?.toLowerCase();
    const text = node?.['#text'];
    if (type === 'xhtml' || type === 'application/xhtml+xml') {
        return typeof text === 'string' ? xhtmlMarkup(text) : undefined;
    }
    if (type === 'text' || type === 'text/plain') {
        return typeof text === 'string' ? escaped(rawHtml(text)) : undefined;
    }
    return htmlFromValue(value);
};
