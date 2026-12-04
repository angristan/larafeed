import { McpServer } from '@modelcontextprotocol/server';

import { registerShowEntries } from './app';
import {
    registerGetEntries,
    registerListEntries,
    registerSearchEntries,
    registerUpdateEntries,
} from './entry-tools';
import {
    registerFeedHealth,
    registerListSubscriptions,
    registerSubscribe,
    registerUnsubscribe,
} from './feed-tools';
import type { McpToolServices } from './services';
import type { ToolContext } from './tool';

export { type McpToolServices, McpTools } from './services';

const SERVER_INFO = { name: 'larafeed', version: '1.0.0' } as const;

// Sent once per session. Tool descriptions carry the details.
const INSTRUCTIONS = `Larafeed is the user's feed reader. Entry lists read "id · date (UTC) · feed · title [flags]", with an excerpt or snippet below.
Browse with list_entries, find with search_entries, read with get_entries (fullContent: true fetches the web page when a feed only has a teaser). Reading does not mark entries read; update_entries does.
show_entries displays entries as an interactive card, only when the user wants to see or browse them.
Confirm with the user before unsubscribe.`;

export const makeMcpServer = (
    services: McpToolServices,
    userId: number,
): McpServer => {
    const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS });
    const context: ToolContext = { server, services, userId };

    // tools/list follows registration order.
    registerListSubscriptions(context);
    registerListEntries(context);
    registerShowEntries(context);
    registerSearchEntries(context);
    registerGetEntries(context);
    registerUpdateEntries(context);
    registerFeedHealth(context);
    registerSubscribe(context);
    registerUnsubscribe(context);

    return server;
};
