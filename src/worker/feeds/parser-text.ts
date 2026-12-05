import { ALL_ENTITIES, COMMON_HTML } from '@nodable/entities';

export const boundedText = (
    value: string | undefined,
    maximum: number,
): string | undefined => value?.slice(0, maximum);

const titleEntities: Readonly<Record<string, string>> = {
    ...ALL_ENTITIES,
    ...COMMON_HTML,
};

export const decodedCodePoint = (value: string, radix: 10 | 16): string => {
    const codePoint = Number.parseInt(value, radix);
    return codePoint === 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ? '\ufffd'
        : String.fromCodePoint(codePoint);
};

/** Decode one bounded entity layer. Markup is returned as literal text only. */
export const plainTextTitle = (
    value: string | undefined,
    maximum: number,
): string | undefined =>
    boundedText(value, maximum)?.replace(
        /&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/gu,
        (
            match,
            decimal: string | undefined,
            hexadecimal: string | undefined,
            named: string | undefined,
        ) => {
            if (decimal !== undefined) {
                return decodedCodePoint(decimal, 10);
            }
            if (hexadecimal !== undefined) {
                return decodedCodePoint(hexadecimal, 16);
            }
            return named === undefined
                ? match
                : (titleEntities[named] ?? match);
        },
    );

export const escaped = (value: string): string =>
    value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');
