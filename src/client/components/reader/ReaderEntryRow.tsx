import { VisuallyHidden } from '@mantine/core';
import { IconCheck, IconStarFilled } from '@tabler/icons-react';
import { memo } from 'react';
import { Link } from 'react-router';

import type { ReaderEntryPage } from '../../api/reader';
import { formatDateTime, formatRelativeTime } from '../../formatTime';
import { FeedFavicon } from './FeedFavicon';
import classes from './Reader.module.css';

interface ReaderEntryRowProps {
    readonly entry: ReaderEntryPage['entries'][number];
    readonly href: string;
    readonly active: boolean;
    readonly onPrefetchEntry: (entryId: number) => void;
}

// The virtualizer re-renders the list on every scroll tick and every selection
// change. Each row lives in a memoized component so only rows whose own props
// changed are reconciled instead of the whole mounted window.
export const ReaderEntryRow = memo(function ReaderEntryRow({
    entry,
    href,
    active,
    onPrefetchEntry,
}: ReaderEntryRowProps) {
    const feedName = entry.customFeedName ?? entry.feedName;

    return (
        <Link
            id={`reader-entry-${entry.id}`}
            aria-current={active ? 'true' : undefined}
            className={`${classes.entry} ${
                active ? classes.activeEntry : ''
            } ${entry.read ? classes.readEntry : ''}`}
            data-read={entry.read}
            onFocus={() => onPrefetchEntry(entry.id)}
            onMouseEnter={() => onPrefetchEntry(entry.id)}
            to={href}
        >
            <span
                aria-hidden="true"
                className={classes.unreadMarker}
                data-read={entry.read || undefined}
            >
                {entry.read && <IconCheck size={11} stroke={2.5} />}
            </span>
            <VisuallyHidden>
                {entry.read ? 'Read entry. ' : 'Unread entry. '}
            </VisuallyHidden>
            <span className={classes.entryCopy}>
                <span className={classes.entryTitle}>
                    {entry.title || 'Untitled entry'}
                    {entry.starred && (
                        <IconStarFilled
                            aria-label="Favorite"
                            className={classes.starredIcon}
                            size={14}
                        />
                    )}
                </span>
                <span className={classes.entryMeta}>
                    <span className={classes.feedMeta}>
                        <FeedFavicon
                            isDark={entry.faviconIsDark}
                            name={feedName}
                            size={16}
                            src={entry.faviconUrl}
                        />
                        <span title={feedName}>{feedName}</span>
                    </span>
                    <time
                        dateTime={new Date(entry.publishedAt).toISOString()}
                        title={formatDateTime(entry.publishedAt)}
                    >
                        {formatRelativeTime(entry.publishedAt)}
                    </time>
                </span>
            </span>
        </Link>
    );
});
