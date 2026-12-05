import { decodedCodePoint, escaped } from './parser-text';

export type XmlRecord = Record<string, unknown>;

export const record = (value: unknown): XmlRecord | undefined =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as XmlRecord)
        : undefined;

export const firstRecord = (value: unknown): XmlRecord | undefined => {
    if (Array.isArray(value)) {
        return record(value[0]);
    }
    return record(value);
};

export const array = (value: unknown): readonly unknown[] =>
    value === undefined ? [] : Array.isArray(value) ? value : [value];

export const scalarText = (value: unknown): string | undefined => {
    if (typeof value === 'string' || typeof value === 'number') {
        const text = String(value).trim();
        return text === '' ? undefined : text;
    }
    if (Array.isArray(value)) {
        for (const item of value) {
            const text = scalarText(item);
            if (text !== undefined) {
                return text;
            }
        }
        return undefined;
    }
    const object = record(value);
    if (object === undefined) {
        return undefined;
    }
    return scalarText(object['#text']) ?? scalarText(object.name);
};

export const firstText = (
    object: XmlRecord,
    ...keys: readonly string[]
): string | undefined => {
    for (const key of keys) {
        const text = scalarText(object[key]);
        if (text !== undefined) {
            return text;
        }
    }
    return undefined;
};

const decodeXmlEntities = (value: string): string =>
    value.replace(
        /&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|(amp|apos|gt|lt|quot));/gu,
        (
            match,
            decimal: string | undefined,
            hexadecimal: string | undefined,
            named: string | undefined,
        ) => {
            if (decimal !== undefined) return decodedCodePoint(decimal, 10);
            if (hexadecimal !== undefined) {
                return decodedCodePoint(hexadecimal, 16);
            }
            return named === undefined ? match : namedEntities[named];
        },
    );

const namedEntities: Readonly<Record<string, string>> = {
    amp: '&',
    apos: "'",
    gt: '>',
    lt: '<',
    quot: '"',
};

export const rawHtml = (value: string): string => {
    const output: string[] = [];
    const cdata = /<!\[CDATA\[([\s\S]*?)\]\]>/gu;
    let cursor = 0;

    for (const match of value.matchAll(cdata)) {
        const index = match.index;
        output.push(decodeXmlEntities(value.slice(cursor, index)), match[1]);
        cursor = index + match[0].length;
    }
    output.push(decodeXmlEntities(value.slice(cursor)));
    return output.join('');
};

export const htmlFromValue = (value: unknown): string | undefined => {
    if (typeof value === 'string' || typeof value === 'number') {
        return rawHtml(String(value));
    }
    if (Array.isArray(value)) {
        const html = value.map(htmlFromValue).filter(Boolean).join('');
        return html === '' ? undefined : html;
    }
    const object = record(value);
    if (object === undefined) {
        return undefined;
    }

    const output: string[] = [];
    if (object['#text'] !== undefined) {
        output.push(rawHtml(String(object['#text'])));
    }
    for (const [name, child] of Object.entries(object)) {
        if (name === '#text' || name.startsWith('@_')) {
            continue;
        }
        for (const item of array(child)) {
            const inner = htmlFromValue(item) ?? '';
            const attributes = record(item);
            const serializedAttributes =
                attributes === undefined
                    ? ''
                    : Object.entries(attributes)
                          .filter(([attribute]) => attribute.startsWith('@_'))
                          .map(
                              ([attribute, attributeValue]) =>
                                  ` ${attribute.slice(2)}="${escaped(String(attributeValue))}"`,
                          )
                          .join('');
            output.push(`<${name}${serializedAttributes}>${inner}</${name}>`);
        }
    }
    return output.length === 0 ? undefined : output.join('');
};
