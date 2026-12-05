import { createMcpHandler } from '@modelcontextprotocol/server';

import { safeErrorClass } from '../observability';
import type { McpResourceContext } from './oauth';
import { MCP_PATH } from './protocol';
import { type McpToolServices, makeMcpServer } from './server';

/*
 * The MCP protocol code. routes.ts imports this module on the first /mcp
 * request, so other requests do not load the MCP SDK and zod at startup.
 */

/** Serves one authenticated MCP request with a fresh, stateless server. */
export const serveMcp = (
    tools: McpToolServices,
    request: Request,
    ctx: McpResourceContext,
): Promise<Response> => {
    const handler = createMcpHandler(
        () => makeMcpServer(tools, ctx.props.userId),
        {
            // Tools return one result and never stream progress.
            responseMode: 'json',
            onerror: (error) => {
                console.warn({
                    event: 'mcp.protocol.error',
                    errorClass: safeErrorClass(error),
                });
            },
        },
    );
    return handler.fetch(request, {
        authInfo: {
            token: ctx.auth.token,
            clientId: ctx.auth.clientId ?? '',
            scopes: ctx.auth.scope,
            ...(ctx.auth.expiresAt === undefined
                ? {}
                : { expiresAt: ctx.auth.expiresAt }),
            resource: new URL(ctx.auth.audience),
            resourceMetadataUrl: new URL(
                `/.well-known/oauth-protected-resource${MCP_PATH}`,
                ctx.auth.audience,
            ).href,
        },
    });
};
