import { Group, Loader, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import type { AppToken } from '../api/appTokens';
import {
    ApplicationPage,
    ApplicationSectionHeader,
    ApplicationSettingsContent,
    ApplicationWorkSurface,
} from '../components/ApplicationPage';
import { RetryAlert } from '../components/ErrorAlert';
import { appTokenListQueryOptions } from '../queries/appTokens';
import { AppTokenTable } from './appTokens/AppTokenTable';
import { ConnectionDetails } from './appTokens/ConnectionDetails';
import { CreateTokenSection } from './appTokens/CreateTokenSection';
import { RevokeTokenModal } from './appTokens/RevokeTokenModal';

export function AppTokensPage() {
    const tokensQuery = useQuery(appTokenListQueryOptions);
    const [tokenToRevoke, setTokenToRevoke] = useState<AppToken | null>(null);

    const sortedTokens = useMemo(
        () =>
            [...(tokensQuery.data?.tokens ?? [])].sort(
                (left, right) => right.createdAt - left.createdAt,
            ),
        [tokensQuery.data?.tokens],
    );

    return (
        <ApplicationPage
            activePage="settings"
            pageTitle="App tokens"
            settingsNavigation
        >
            <RevokeTokenModal
                onClose={() => setTokenToRevoke(null)}
                token={tokenToRevoke}
            />

            <ApplicationSettingsContent
                description="Give compatible feed reader apps limited, revocable access without sharing your passkey."
                title="App tokens"
            >
                <ApplicationWorkSurface>
                    <section aria-labelledby="active-tokens-heading">
                        <ApplicationSectionHeader
                            actions={
                                tokensQuery.isFetching &&
                                !tokensQuery.isPending ? (
                                    <Group
                                        aria-live="polite"
                                        gap="xs"
                                        role="status"
                                    >
                                        <Loader size="xs" />
                                        <Text c="dimmed" size="xs">
                                            Updating…
                                        </Text>
                                    </Group>
                                ) : undefined
                            }
                            title={
                                <span id="active-tokens-heading">
                                    Active tokens
                                </span>
                            }
                        />

                        {tokensQuery.isPending && (
                            <Group aria-live="polite" gap="xs" role="status">
                                <Loader size="xs" />
                                <Text c="dimmed" size="sm">
                                    Loading app tokens…
                                </Text>
                            </Group>
                        )}

                        {tokensQuery.isError && (
                            <RetryAlert
                                error={tokensQuery.error}
                                onRetry={() => void tokensQuery.refetch()}
                                title="App tokens are unavailable"
                            />
                        )}

                        {tokensQuery.data !== undefined && (
                            <AppTokenTable
                                tokens={sortedTokens}
                                onRevoke={setTokenToRevoke}
                            />
                        )}
                    </section>
                </ApplicationWorkSurface>

                <ApplicationWorkSurface>
                    <CreateTokenSection />
                </ApplicationWorkSurface>

                <ApplicationWorkSurface>
                    <ConnectionDetails />
                </ApplicationWorkSurface>
            </ApplicationSettingsContent>
        </ApplicationPage>
    );
}
