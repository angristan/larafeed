import {
    type CallToolResult,
    type McpServer,
    requireScopes,
} from '@modelcontextprotocol/server';
import { Cause, Effect, Exit, Schema } from 'effect';

import { errorTag } from '../errors';
import { safeErrorClass, spanNames, traceAsync } from '../observability';
import { MCP_READ_SCOPE, MCP_WRITE_SCOPE } from './protocol';
import type { McpToolServices } from './services';

/** What a tool registration closes over: one server per request and user. */
export type ToolContext = {
    server: McpServer;
    services: McpToolServices;
    userId: number;
};

// Every write tool needs both scopes: the client steps up to `mcp:write` when
// the user granted read access only.
export const writeScopes = requireScopes(MCP_READ_SCOPE, MCP_WRITE_SCOPE);

export const iso = (timestamp: number | null): string | null =>
    timestamp === null ? null : new Date(timestamp).toISOString();

/** Small results: the JSON is already compact. */
export const jsonResult = (value: Record<string, unknown>): CallToolResult => ({
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value,
});

/** Compact text for the model; the full JSON for clients that read it. */
export const textResult = (
    text: string,
    value: Record<string, unknown>,
): CallToolResult => ({
    content: [{ type: 'text', text }],
    structuredContent: value,
});

export const readOnly = { readOnlyHint: true, openWorldHint: false } as const;
export const writes = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
} as const;

const errorResult = (message: string): CallToolResult => ({
    isError: true,
    content: [{ type: 'text', text: message }],
});

export class ToolInputError extends Schema.TaggedError<ToolInputError>()(
    'ToolInputError',
    { message: Schema.String },
) {}

const feedErrorMessages: Readonly<Record<string, string>> = {
    invalid_url: 'The URL is not a valid public http(s) URL.',
    unresolvable_host: 'The website host name does not resolve.',
    unsupported_feed: 'No RSS, Atom, RDF, or JSON feed was found at that URL.',
    feed_too_large: 'The feed is too large to import.',
    upstream_rate_limited:
        'The website is rate limiting Larafeed. Try again later.',
    temporarily_unavailable:
        'The website did not respond correctly. Try again later.',
};

/**
 * Turns a failure into a message the model can act on. Returns undefined for
 * unexpected failures, which are logged and reported generically.
 */
const expectedFailureMessage = (error: unknown): string | undefined => {
    switch (errorTag(error)) {
        case 'ToolInputError':
            return (error as ToolInputError).message;
        case 'NotFound':
            return 'Not found. The entry or feed does not exist in this account.';
        case 'ValidationError':
            return 'Invalid arguments.';
        case 'SubscriptionConflict':
            return `Conflict: ${String(Reflect.get(error as object, 'reason'))}.`;
        case 'SubscriptionFeedError':
            return (
                feedErrorMessages[
                    String(Reflect.get(error as object, 'reason'))
                ] ?? 'The feed could not be added.'
            );
        case 'RateLimited':
            return 'Too many subscription attempts. Try again in a minute.';
        case 'StorageError':
            return 'Larafeed is temporarily unavailable. Try again.';
        default:
            return undefined;
    }
};

/**
 * Runs one tool call inside an `app.mcp.tool.call` span. Expected failures
 * become tool errors (`isError: true`) so the model can recover; anything else
 * is logged without arguments, which can contain private reading data.
 */
export const runTool = (
    tool: string,
    program: Effect.Effect<CallToolResult, unknown>,
): Promise<CallToolResult> =>
    traceAsync(
        spanNames.mcpToolCall,
        { 'app.mcp.tool': tool },
        async (span) => {
            const exit = await Effect.runPromiseExit(program);
            if (Exit.isSuccess(exit)) return exit.value;

            const error = Cause.squash(exit.cause);
            const errorClass = safeErrorClass(error);
            span.setAttribute('app.mcp.tool.error', errorClass);
            const message = expectedFailureMessage(error);
            if (message !== undefined) return errorResult(message);

            console.error({
                event: 'mcp.tool.failed',
                tool,
                errorClass,
            });
            return errorResult('Larafeed hit an unexpected error. Try again.');
        },
    );
