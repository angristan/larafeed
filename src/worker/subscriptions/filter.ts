import type { SubscriptionFilterRules } from '@shared/schemas/subscriptions';

import {
    compileSafePattern,
    matchesSafePattern,
    type PatternInput,
    patternInput,
    type SafePattern,
} from './filter-nfa';
import { foldCase } from './filter-pattern';

export interface FilterCandidate {
    readonly title: string;
    readonly author: string | null;
    readonly contentHtml: string | null;
}

interface CompiledPattern {
    readonly safePattern: SafePattern | null;
    readonly literal: string;
}

export interface CompiledSubscriptionFilterRules {
    readonly title: readonly CompiledPattern[];
    readonly content: readonly CompiledPattern[];
    readonly author: readonly CompiledPattern[];
}

const compilePattern = (pattern: string): CompiledPattern => {
    const safePattern = compileSafePattern(pattern);
    return {
        safePattern,
        literal: safePattern === null ? foldCase(pattern) : '',
    };
};

export const compileFilterRules = (
    rules: SubscriptionFilterRules,
): CompiledSubscriptionFilterRules => ({
    title: rules.excludeTitle.map(compilePattern),
    content: rules.excludeContent.map(compilePattern),
    author: rules.excludeAuthor.map(compilePattern),
});

const matches = (
    patterns: readonly CompiledPattern[],
    value: string,
): boolean => {
    // Split and fold the text once for all patterns. Entry content can be
    // large, and a subscription can have many patterns.
    let folded: string | undefined;
    let input: PatternInput | undefined;
    return patterns.some((pattern) => {
        if (pattern.safePattern === null) {
            folded ??= foldCase(value);
            return folded.includes(pattern.literal);
        }
        input ??= patternInput(value);
        return matchesSafePattern(pattern.safePattern, input);
    });
};

export const matchesSubscriptionFilter = (
    candidate: FilterCandidate,
    rules: CompiledSubscriptionFilterRules,
): boolean =>
    matches(rules.title, candidate.title) ||
    matches(rules.content, candidate.contentHtml ?? '') ||
    matches(rules.author, candidate.author ?? '');
