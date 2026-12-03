/** Reading bounded response bodies. */

export const concatenate = (
    chunks: readonly Uint8Array[],
): Uint8Array<ArrayBuffer> => {
    const bytes = new Uint8Array(
        chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
    );
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return bytes;
};

/**
 * Reads the whole stream. Returns null, and cancels the stream, as soon as
 * it passes `maximum` bytes.
 */
export const readAtMost = async (
    stream: ReadableStream<Uint8Array>,
    maximum: number,
): Promise<Uint8Array<ArrayBuffer> | null> => {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) return concatenate(chunks);
            total += value.byteLength;
            if (total > maximum) {
                await reader.cancel();
                return null;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
};

/** The media type of the response, lowercased, without parameters. */
export const mediaType = (response: Response): string =>
    response.headers
        .get('content-type')
        ?.split(';', 1)[0]
        ?.trim()
        .toLowerCase() ?? '';

/**
 * Whether the Content-Length header, if any, is a valid length of at most
 * `maximum` bytes.
 */
export const declaresAtMost = (response: Response, maximum: number) => {
    const length = response.headers.get('content-length');
    return (
        length === null || (/^\d+$/u.test(length) && Number(length) <= maximum)
    );
};
