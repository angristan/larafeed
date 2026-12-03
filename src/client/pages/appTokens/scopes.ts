import type { AppTokenScope } from '@shared/schemas/auth';

export const scopePresentation = {
    'google-reader': {
        label: 'Google Reader',
        description: 'Use this token with Google Reader-compatible clients.',
    },
    fever: {
        label: 'Fever',
        description: 'Use this token with Fever-compatible clients.',
    },
} as const satisfies Record<
    AppTokenScope,
    { readonly label: string; readonly description: string }
>;

export const appTokenScopes: readonly AppTokenScope[] = [
    'google-reader',
    'fever',
];

export function isAppTokenScope(value: string): value is AppTokenScope {
    return value === 'google-reader' || value === 'fever';
}
