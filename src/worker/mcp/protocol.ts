import type { McpScope } from '@shared/schemas/mcp';

/*
 * The MCP and OAuth endpoint paths and scopes. They live apart from oauth.ts
 * so that routing them does not load the OAuth library at Worker startup.
 */

export const MCP_PATH = '/mcp';
export const AUTHORIZE_PATH = '/authorize';
export const TOKEN_PATH = '/oauth/token';
export const REGISTER_PATH = '/oauth/register';

export const MCP_READ_SCOPE = 'mcp:read' satisfies McpScope;
export const MCP_WRITE_SCOPE = 'mcp:write' satisfies McpScope;
export const MCP_SCOPES: readonly McpScope[] = [
    MCP_READ_SCOPE,
    MCP_WRITE_SCOPE,
];
