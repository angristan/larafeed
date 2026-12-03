import {
    ActionIcon,
    type ActionIconProps,
    Button,
    Group,
    Menu,
    Text,
    Tooltip,
} from '@mantine/core';
import {
    IconArchive,
    IconArchiveOff,
    IconArrowLeft,
    IconArticleFilled,
    IconBook,
    IconCircle,
    IconCircleFilled,
    IconExternalLink,
    IconRobot,
    IconStar,
    IconStarFilled,
    IconWorldDownload,
} from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import type { ComponentPropsWithoutRef } from 'react';

import type { ReaderEntry, ReaderEntryPage } from '../../api/reader';
import { subscriptionManagementQueryOptions } from '../../queries/subscriptions';
import { ArticleTextControl } from './ArticleTextControl';
import { FeedActions } from './FeedActions';
import { FeedFavicon } from './FeedFavicon';
import classes from './Reader.module.css';

export type ShownEntry = ReaderEntry | ReaderEntryPage['entries'][number];

export interface EntryToolbarProps {
    readonly entry: ShownEntry;
    readonly fullArticle: boolean;
    readonly onToggleFullArticle: () => void;
    readonly readPending: boolean;
    readonly starPending: boolean;
    readonly archivePending: boolean;
    readonly summarize: boolean;
    readonly onBack: () => void;
    readonly onSetSummarize: (summarize: boolean) => void;
    readonly onSetRead: (read: boolean) => void;
    readonly onSetStarred: (starred: boolean) => void;
    readonly onSetArchived: (archived: boolean) => void;
}

/** A 36px icon button with a tooltip, as used across the toolbar. */
function ToolbarAction({
    tooltip,
    ...props
}: { readonly tooltip: string } & ActionIconProps &
    ComponentPropsWithoutRef<'button'> &
    Record<`data-${string}`, unknown>) {
    return (
        <Tooltip label={tooltip}>
            <ActionIcon color="gray" size={36} variant="subtle" {...props} />
        </Tooltip>
    );
}

export function EntryToolbar({
    entry,
    fullArticle,
    onToggleFullArticle,
    readPending,
    starPending,
    archivePending,
    summarize,
    onBack,
    onSetSummarize,
    onSetRead,
    onSetStarred,
    onSetArchived,
}: EntryToolbarProps) {
    const management = useQuery(subscriptionManagementQueryOptions);
    const managedSubscription = management.data?.subscriptions.find(
        (subscription) => subscription.feedId === entry.feedId,
    );
    const feedName = entry.customFeedName ?? entry.feedName;
    const fullArticleLabel = fullArticle
        ? 'Show the feed version'
        : 'Fetch the full article';

    return (
        <div className={classes.detailToolbar} data-entry-toolbar>
            <div className={classes.detailHeader}>
                <Group
                    className={classes.sourceIdentity}
                    data-toolbar-source
                    gap="xs"
                    wrap="nowrap"
                >
                    <Button
                        aria-label="Back to entry list"
                        className={classes.mobileOnly}
                        leftSection={
                            <IconArrowLeft aria-hidden="true" size={16} />
                        }
                        onClick={onBack}
                        size="xs"
                        variant="subtle"
                    >
                        Back
                    </Button>
                    <span className={classes.sourceFavicon}>
                        <FeedFavicon
                            isDark={entry.faviconIsDark}
                            name={feedName}
                            size={18}
                            src={entry.faviconUrl}
                        />
                    </span>
                    <Text
                        c="dimmed"
                        className={classes.sourceName}
                        lineClamp={1}
                        size="xs"
                    >
                        {feedName}
                    </Text>
                </Group>

                <Group
                    className={classes.toolbarControls}
                    gap={0}
                    wrap="nowrap"
                >
                    <ArticleTextControl />
                    {entry.url !== null && (
                        <>
                            <Group
                                className={classes.accessActions}
                                data-toolbar-content
                                gap={2}
                                wrap="nowrap"
                            >
                                <ToolbarAction
                                    aria-label={fullArticleLabel}
                                    className={classes.fullToggle}
                                    data-full-article={fullArticle || undefined}
                                    onClick={onToggleFullArticle}
                                    tooltip={fullArticleLabel}
                                >
                                    {fullArticle ? (
                                        <IconArticleFilled size={16} />
                                    ) : (
                                        <IconWorldDownload
                                            size={16}
                                            stroke={2}
                                        />
                                    )}
                                </ToolbarAction>
                                <Tooltip label="Open original article in a new tab">
                                    <ActionIcon
                                        aria-label="Open original article in a new tab"
                                        color="gray"
                                        component="a"
                                        href={entry.url}
                                        rel="noopener noreferrer"
                                        size={36}
                                        target="_blank"
                                        variant="subtle"
                                    >
                                        <IconExternalLink
                                            size={16}
                                            stroke={2}
                                        />
                                    </ActionIcon>
                                </Tooltip>
                            </Group>
                            <span
                                aria-hidden="true"
                                className={classes.toolbarDivider}
                            />
                        </>
                    )}

                    <Group
                        className={classes.entryActions}
                        data-toolbar-actions
                        gap={2}
                        wrap="nowrap"
                    >
                        <ToolbarAction
                            aria-label={
                                entry.starred
                                    ? 'Remove entry from favorites'
                                    : 'Add entry to favorites'
                            }
                            loading={starPending}
                            onClick={() => onSetStarred(!entry.starred)}
                            tooltip={
                                entry.starred
                                    ? 'Remove from favorites'
                                    : 'Add to favorites'
                            }
                        >
                            {entry.starred ? (
                                <IconStarFilled size={16} stroke={2.5} />
                            ) : (
                                <IconStar size={16} stroke={2.5} />
                            )}
                        </ToolbarAction>

                        <ToolbarAction
                            aria-label={
                                entry.read
                                    ? 'Mark entry as unread'
                                    : 'Mark entry as read'
                            }
                            data-direct-read-action
                            loading={readPending}
                            onClick={() => onSetRead(!entry.read)}
                            tooltip={
                                entry.read ? 'Mark as unread' : 'Mark as read'
                            }
                        >
                            {entry.read ? (
                                <IconCircle size={16} stroke={2.5} />
                            ) : (
                                <IconCircleFilled size={16} stroke={2.5} />
                            )}
                        </ToolbarAction>

                        {/* Entry actions do not depend on the feed
                            management data; FeedActions disables the
                            feed items that need it until it loads. */}
                        <FeedActions
                            categories={management.data?.categories ?? []}
                            entrySection={
                                <>
                                    <Menu.Label>Entry</Menu.Label>
                                    <Menu.Item
                                        leftSection={
                                            summarize ? (
                                                <IconBook size={14} />
                                            ) : (
                                                <IconRobot size={14} />
                                            )
                                        }
                                        onClick={() =>
                                            onSetSummarize(!summarize)
                                        }
                                    >
                                        {summarize
                                            ? 'Show article'
                                            : 'Show AI summary'}
                                    </Menu.Item>
                                    <Menu.Item
                                        disabled={readPending}
                                        leftSection={
                                            entry.read ? (
                                                <IconCircle size={14} />
                                            ) : (
                                                <IconCircleFilled size={14} />
                                            )
                                        }
                                        onClick={() => onSetRead(!entry.read)}
                                    >
                                        {entry.read
                                            ? 'Mark as unread'
                                            : 'Mark as read'}
                                    </Menu.Item>
                                    <Menu.Item
                                        disabled={archivePending}
                                        leftSection={
                                            entry.archived ? (
                                                <IconArchiveOff size={14} />
                                            ) : (
                                                <IconArchive size={14} />
                                            )
                                        }
                                        onClick={() =>
                                            onSetArchived(!entry.archived)
                                        }
                                    >
                                        {entry.archived
                                            ? 'Restore entry'
                                            : 'Archive entry'}
                                    </Menu.Item>
                                    <Menu.Divider />
                                </>
                            }
                            managed={managedSubscription}
                            onUnsubscribed={onBack}
                            subscription={{
                                feedId: entry.feedId,
                                feedName: entry.feedName,
                                customFeedName: entry.customFeedName,
                                unreadCount:
                                    managedSubscription?.unreadCount ?? 0,
                            }}
                            trigger="toolbar"
                        />
                    </Group>
                </Group>
            </div>
        </div>
    );
}
