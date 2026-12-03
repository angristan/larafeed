import {
    ActionIcon,
    Code,
    CopyButton,
    Group,
    Stack,
    Text,
    Tooltip,
} from '@mantine/core';
import { IconCheck, IconCopy } from '@tabler/icons-react';

import { ApplicationSectionHeader } from '../../components/ApplicationPage';
import classes from '../McpPage.module.css';

export function ConnectAppSection({
    endpointUrl,
}: {
    readonly endpointUrl: string;
}) {
    return (
        <section aria-labelledby="mcp-connect-heading">
            <ApplicationSectionHeader
                description="Add this URL as a remote MCP server (Streamable HTTP) in your MCP client. The client opens Larafeed in your browser so you can approve access."
                title={<span id="mcp-connect-heading">Connect an app</span>}
            />
            <Stack gap="sm">
                <Group gap={4} wrap="nowrap">
                    <Code aria-label="MCP server URL" className={classes.url}>
                        {endpointUrl}
                    </Code>
                    <CopyButton timeout={1500} value={endpointUrl}>
                        {({ copied, copy }) => (
                            <Tooltip
                                label={copied ? 'Copied' : 'Copy'}
                                withArrow
                            >
                                <ActionIcon
                                    aria-label="Copy MCP server URL"
                                    onClick={copy}
                                    variant="subtle"
                                >
                                    {copied ? (
                                        <IconCheck
                                            aria-hidden="true"
                                            size={16}
                                        />
                                    ) : (
                                        <IconCopy
                                            aria-hidden="true"
                                            size={16}
                                        />
                                    )}
                                </ActionIcon>
                            </Tooltip>
                        )}
                    </CopyButton>
                </Group>
                <Text c="dimmed" size="xs">
                    Apps can list feeds and articles, read article text, mark
                    articles read, add them to favorites or archive them, and
                    subscribe or unsubscribe. You choose read-only or read and
                    write access when you approve.
                </Text>
            </Stack>
        </section>
    );
}
