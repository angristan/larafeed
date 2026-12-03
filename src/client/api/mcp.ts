import { McpSettingsResponse } from '@shared/schemas/mcp';
import { Effect } from 'effect';

import { ApiClientError, jsonClient } from './jsonClient';

export type McpSettings = typeof McpSettingsResponse.Type;
export type McpConnectedClient = McpSettings['clients'][number];

export class McpClientError extends ApiClientError {
    readonly _tag = 'McpClientError';
    override readonly name = 'McpClientError';
}

const { requestJson } = jsonClient('MCP settings', McpClientError);

export const getMcpSettings = Effect.fn('McpClient.get')(() =>
    requestJson('/api/mcp', McpSettingsResponse),
);

export const updateMcpSettings = Effect.fn('McpClient.update')(
    (input: { readonly enabled: boolean; readonly csrfToken: string }) =>
        requestJson('/api/mcp', McpSettingsResponse, {
            method: 'PUT',
            body: { enabled: input.enabled },
            csrfToken: input.csrfToken,
        }),
);

export const disconnectMcpClient = Effect.fn('McpClient.disconnect')(
    (input: { readonly grantId: string; readonly csrfToken: string }) =>
        requestJson(
            `/api/mcp/clients/${encodeURIComponent(input.grantId)}`,
            McpSettingsResponse,
            { method: 'DELETE', csrfToken: input.csrfToken },
        ),
);
