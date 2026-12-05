import type { SubscriptionFilterRules } from '@shared/schemas/subscriptions';

export const MAX_FILTER_PATTERNS_PER_FIELD = 20;
export const MAX_FILTER_PATTERN_LENGTH = 200;

const emptyRules = (): SubscriptionFilterRules => ({
    excludeTitle: [],
    excludeContent: [],
    excludeAuthor: [],
});

const stringArray = (value: unknown): readonly string[] | null => {
    if (!Array.isArray(value)) return null;
    const result: string[] = [];
    for (const item of value) {
        if (typeof item !== 'string') return null;
        // Legacy filter compilation ignored empty rows left by the editor.
        if (item.length === 0) continue;
        if (item.length > MAX_FILTER_PATTERN_LENGTH) return null;
        result.push(item);
        if (result.length > MAX_FILTER_PATTERNS_PER_FIELD) return null;
    }
    return result;
};

export const parseStoredFilterRules = (
    value: string | null,
): SubscriptionFilterRules => {
    if (value === null) return emptyRules();
    try {
        const parsed: unknown = JSON.parse(value);
        if (typeof parsed !== 'object' || parsed === null) return emptyRules();
        const record = parsed as Record<string, unknown>;
        const excludeTitle = stringArray(
            record.excludeTitle ?? record.exclude_title ?? [],
        );
        const excludeContent = stringArray(
            record.excludeContent ?? record.exclude_content ?? [],
        );
        const excludeAuthor = stringArray(
            record.excludeAuthor ?? record.exclude_author ?? [],
        );
        if (
            excludeTitle === null ||
            excludeContent === null ||
            excludeAuthor === null
        ) {
            return emptyRules();
        }
        return { excludeTitle, excludeContent, excludeAuthor };
    } catch {
        return emptyRules();
    }
};

export const serializeFilterRules = (
    rules: SubscriptionFilterRules,
): string | null => {
    if (
        rules.excludeTitle.length === 0 &&
        rules.excludeContent.length === 0 &&
        rules.excludeAuthor.length === 0
    ) {
        return null;
    }
    return JSON.stringify({
        exclude_title: rules.excludeTitle,
        exclude_content: rules.excludeContent,
        exclude_author: rules.excludeAuthor,
    });
};

// Every accepted pattern is safe because unsupported regex syntax is matched as
// literal text. Length limits still bound parser and matcher construction work.
export const isSafeFilterPattern = (pattern: string): boolean =>
    pattern.length > 0 && pattern.length <= MAX_FILTER_PATTERN_LENGTH;

export const validateFilterRules = (rules: SubscriptionFilterRules): boolean =>
    rules.excludeTitle.length <= MAX_FILTER_PATTERNS_PER_FIELD &&
    rules.excludeContent.length <= MAX_FILTER_PATTERNS_PER_FIELD &&
    rules.excludeAuthor.length <= MAX_FILTER_PATTERNS_PER_FIELD &&
    [
        ...rules.excludeTitle,
        ...rules.excludeContent,
        ...rules.excludeAuthor,
    ].every(isSafeFilterPattern);

export const sameRules = (
    left: SubscriptionFilterRules,
    right: SubscriptionFilterRules,
): boolean =>
    JSON.stringify(left.excludeTitle) === JSON.stringify(right.excludeTitle) &&
    JSON.stringify(left.excludeContent) ===
        JSON.stringify(right.excludeContent) &&
    JSON.stringify(left.excludeAuthor) === JSON.stringify(right.excludeAuthor);
