import viewHtml from 'virtual:larafeed-mcp-view';
import {
    registerAppResource,
    registerAppTool,
} from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/server';
import type { ReaderEntry } from '@shared/schemas/reader';
import { ReaderFilter } from '@shared/schemas/reader';
import { Effect, Schema } from 'effect';

import {
    SHOW_ENTRIES_TOOL,
    type ShowEntriesData,
    type ShowEntry,
    VIEW_URI,
} from '../../mcp-app/contract';
import { excerptsFor } from './entries';
import {
    DEFAULT_EXCERPT_CHARS,
    DEFAULT_PAGE_SIZE,
    dateRange,
    entryScope,
    parseCursor,
    rangeFields,
    scopeFields,
} from './entry-query';
import { MAX_UPDATE_IDS } from './entry-tools';
import { entryLine, lines } from './format';
import { described, intBetween, SafeId, toolInput } from './schema';
import { readOnly, runTool, type ToolContext, textResult } from './tool';

/*
 * The MCP App: an interactive entry card that hosts with MCP Apps support
 * (Claude, ChatGPT, VS Code) render inline for `show_entries`. Other hosts
 * ignore the resource and show the tool's text.
 */

const MIME_TYPE = 'text/html;profile=mcp-app';

/** Registers the view HTML. Favicons load from Larafeed's public path. */
export const registerEntriesView = (
    server: McpServer,
    publicOrigin: string,
): void => {
    registerAppResource(
        server,
        'Larafeed entries',
        VIEW_URI,
        { description: 'Interactive list of feed entries.' },
        () => ({
            contents: [
                {
                    uri: VIEW_URI,
                    mimeType: MIME_TYPE,
                    text: viewHtml,
                    _meta: {
                        ui: {
                            // The view makes no requests of its own; it only
                            // loads favicon images from Larafeed.
                            csp: { resourceDomains: [publicOrigin] },
                            prefersBorder: false,
                        },
                    },
                },
            ],
        }),
    );
};

// Only content-addressed favicon assets are public; the image proxy path
// needs a browser session the iframe does not have.
const PUBLIC_FAVICON_PATH = /^\/api\/public\/favicons\/[\w./-]+$/u;

export const toShowEntry = (
    entry: ReaderEntry,
    excerpt: string,
    publicOrigin: string,
): ShowEntry => ({
    id: entry.id,
    title: entry.title,
    url: entry.url,
    feed: entry.customFeedName ?? entry.feedName,
    feedId: entry.feedId,
    faviconUrl:
        entry.faviconUrl !== null && PUBLIC_FAVICON_PATH.test(entry.faviconUrl)
            ? `${publicOrigin}${entry.faviconUrl}`
            : null,
    faviconIsDark: entry.faviconIsDark === true,
    publishedAt: entry.publishedAt,
    read: entry.read,
    starred: entry.starred,
    excerpt,
});

const SHOW_DEFAULTS = { filter: 'unread', limit: DEFAULT_PAGE_SIZE } as const;

const ShowEntriesInput = toolInput(
    Schema.Struct({
        filter: described(ReaderFilter, `Default ${SHOW_DEFAULTS.filter}.`),
        ...scopeFields,
        ...rangeFields,
        entryIds: described(
            Schema.Array(SafeId).check(
                Schema.isMinLength(1),
                Schema.isMaxLength(MAX_UPDATE_IDS),
            ),
            'Show these entries instead, e.g. search results.',
        ),
        limit: described(intBetween(1, 50), `Default ${SHOW_DEFAULTS.limit}.`),
        cursor: Schema.optionalKey(Schema.String),
    }),
);

export const registerShowEntries = ({
    server,
    services,
    userId,
}: ToolContext): void => {
    const { reader } = services;
    registerEntriesView(server, services.publicOrigin);
    registerAppTool(
        server,
        SHOW_ENTRIES_TOOL,
        {
            description:
                'Shows entries to the user as an interactive card to browse, star, and mark read. Use only when the user wants to see entries; use list_entries to read them yourself.',
            inputSchema: ShowEntriesInput,
            annotations: readOnly,
            _meta: { ui: { resourceUri: VIEW_URI } },
        },
        (input) =>
            runTool(
                SHOW_ENTRIES_TOOL,
                Effect.gen(function* () {
                    let total: number;
                    let nextCursor: string | null = null;
                    let found: readonly ReaderEntry[];
                    if (input.entryIds !== undefined) {
                        // One query for the list fields; the card never
                        // shows full content.
                        found = yield* reader.listEntriesByIds(
                            userId,
                            input.entryIds,
                        );
                        total = found.length;
                    } else {
                        const page = yield* reader.listEntries(userId, {
                            scope: yield* entryScope(input),
                            filter: input.filter ?? SHOW_DEFAULTS.filter,
                            orderBy: 'published_at',
                            cursor: yield* parseCursor(input.cursor),
                            pageSize: input.limit ?? SHOW_DEFAULTS.limit,
                            range: yield* dateRange(input),
                        });
                        found = page.entries;
                        total = page.total;
                        nextCursor = page.nextCursor;
                    }
                    const excerpts = yield* excerptsFor(
                        services,
                        userId,
                        found.map((entry) => entry.id),
                        DEFAULT_EXCERPT_CHARS,
                    );
                    const { cursor: _cursor, ...request } = input;
                    const data: ShowEntriesData = {
                        total,
                        nextCursor,
                        request,
                        entries: found.map((entry) =>
                            toShowEntry(
                                entry,
                                excerpts.get(entry.id) ?? '',
                                services.publicOrigin,
                            ),
                        ),
                    };
                    return textResult(
                        lines(
                            `Shown to the user as an interactive card. ${total} entries${nextCursor === null ? '' : ` · next cursor ${nextCursor}`}`,
                            ...data.entries.map((entry) =>
                                entryLine(entry, entry.excerpt),
                            ),
                        ),
                        { ...data },
                    );
                }),
            ),
    );
};
