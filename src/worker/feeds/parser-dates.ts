type ParsedSourceDate =
    | { readonly kind: 'missing' | 'invalid' | 'future' }
    | { readonly kind: 'valid'; readonly timestamp: number };

export const parseSourceDate = (
    value: string | undefined,
    now: number,
): ParsedSourceDate => {
    if (value === undefined) {
        return { kind: 'missing' };
    }
    if (value.length > 256) {
        return { kind: 'invalid' };
    }

    const timestamp = Date.parse(value);
    if (!Number.isFinite(timestamp) || timestamp < 0) {
        return { kind: 'invalid' };
    }
    return timestamp > now ? { kind: 'future' } : { kind: 'valid', timestamp };
};

export const validTimestamp = (date: ParsedSourceDate): number | null =>
    date.kind === 'valid' ? date.timestamp : null;

export const entryDateSelection = (
    rawPublished: string | undefined,
    rawUpdated: string | undefined,
    fetchedAt: number,
):
    | {
          readonly published: number | null;
          readonly sourceUpdatedAt: number | null;
      }
    | undefined => {
    const publishedDate = parseSourceDate(rawPublished, fetchedAt);
    const updatedDate = parseSourceDate(rawUpdated, fetchedAt);

    // Legacy ingestion selects published, then updated, then fetch time. A
    // selected explicit future date drops the entry instead of using fetch time.
    if (
        publishedDate.kind === 'future' ||
        (publishedDate.kind !== 'valid' && updatedDate.kind === 'future')
    ) {
        return undefined;
    }

    return {
        published: validTimestamp(publishedDate),
        sourceUpdatedAt: validTimestamp(updatedDate),
    };
};
