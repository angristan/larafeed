import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';

import { authKeys } from '../queries/auth';
import { LoginPage } from './LoginPage';

const renderLogin = (config: Record<string, unknown>): string => {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(authKeys.config(), config);

    return renderToStaticMarkup(
        <MemoryRouter initialEntries={['/login']}>
            <QueryClientProvider client={queryClient}>
                <MantineProvider>
                    <LoginPage />
                </MantineProvider>
            </QueryClientProvider>
        </MemoryRouter>,
    );
};

describe('LoginPage local development login', () => {
    it('hides the option when the Worker reports it disabled', () => {
        const markup = renderLogin({
            turnstileSiteKey: null,
            devLoginEnabled: false,
        });

        expect(markup).toContain('Continue with a passkey');
        expect(markup).not.toContain('Sign in without passkey');
        expect(markup).not.toContain('Local development only');
    });

    it('treats a missing flag as disabled', () => {
        const markup = renderLogin({ turnstileSiteKey: null });

        expect(markup).toContain('Continue with a passkey');
        expect(markup).not.toContain('Sign in without passkey');
    });

    it('follows the flag, not the presence of usernames', () => {
        const markup = renderLogin({
            turnstileSiteKey: null,
            devLoginEnabled: false,
            devLoginUsernames: ['reader'],
        });

        expect(markup).not.toContain('Sign in without passkey');
        expect(markup).not.toContain('value="reader"');
    });

    it('shows the option below the passkey button when enabled', () => {
        const markup = renderLogin({
            turnstileSiteKey: null,
            devLoginEnabled: true,
            devLoginUsernames: ['reader'],
        });

        expect(markup).toContain('Local development only');
        expect(markup).toContain('Sign in without passkey');
        expect(markup.indexOf('Continue with a passkey')).toBeLessThan(
            markup.indexOf('Sign in without passkey'),
        );
        // The only local user is prefilled.
        expect(markup).toContain('value="reader"');
    });

    it('prefills the first user to create when the database is empty', () => {
        const markup = renderLogin({
            turnstileSiteKey: null,
            devLoginEnabled: true,
            devLoginUsernames: [],
        });

        expect(markup).toContain('value="dev"');
        expect(markup).toContain('No users yet');
    });

    it('does not guess a username when several users exist', () => {
        const markup = renderLogin({
            turnstileSiteKey: null,
            devLoginEnabled: true,
            devLoginUsernames: ['reader', 'writer'],
        });

        expect(markup).toContain('Sign in without passkey');
        expect(markup).not.toContain('value="reader"');
        expect(markup).not.toContain('value="writer"');
    });
});
