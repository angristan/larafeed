import {
    Button,
    Group,
    Loader,
    Menu,
    Text,
    VisuallyHidden,
} from '@mantine/core';
import { IconArrowUp, IconCheck, IconChevronDown } from '@tabler/icons-react';
import { memo } from 'react';
import { Link } from 'react-router';

import { type ReaderState, readerHref } from '../../readerState';
import classes from './Reader.module.css';

const orderLabels = {
    published_at: 'Published',
    created_at: 'Added',
} as const;

const orderOptions = [
    { value: 'published_at', label: 'Date published' },
    { value: 'created_at', label: 'Date added' },
] as const;

function SortMenu({ state }: { readonly state: ReaderState }) {
    return (
        <Menu position="bottom-end" shadow="md" width={180}>
            <Menu.Target>
                <Button
                    color="gray"
                    rightSection={
                        <IconChevronDown aria-hidden="true" size={12} />
                    }
                    size="compact-xs"
                    variant="subtle"
                >
                    <VisuallyHidden>Sort by </VisuallyHidden>
                    {orderLabels[state.orderBy]}
                </Button>
            </Menu.Target>
            <Menu.Dropdown>
                <Menu.Label>Sort by</Menu.Label>
                {orderOptions.map((option) => (
                    <Menu.Item
                        component={Link}
                        key={option.value}
                        leftSection={
                            state.orderBy === option.value ? (
                                <IconCheck aria-hidden="true" size={14} />
                            ) : (
                                <span
                                    style={{
                                        display: 'inline-block',
                                        width: 14,
                                    }}
                                />
                            )
                        }
                        to={readerHref(state, { orderBy: option.value })}
                    >
                        {option.label}
                    </Menu.Item>
                ))}
            </Menu.Dropdown>
        </Menu>
    );
}

// Memoized: the list re-renders on every scroll tick, the header does not
// need to.
export const EntryListHeader = memo(function EntryListHeader({
    state,
    scopeTitle,
    total,
    newEntryCount,
    refreshing,
    onShowNewEntries,
}: {
    readonly state: ReaderState;
    readonly scopeTitle: string;
    readonly total: number | undefined;
    readonly newEntryCount: number;
    readonly refreshing: boolean;
    readonly onShowNewEntries: () => void;
}) {
    return (
        <header className={classes.listHeader}>
            <div className={classes.listHeaderCopy}>
                <Text fw={700} size="sm" title={scopeTitle} truncate>
                    {scopeTitle}
                </Text>
                <Text c="dimmed" size="xs">
                    {total === undefined
                        ? 'Loading entries'
                        : `${total.toLocaleString()} total`}
                </Text>
            </div>
            <Group gap="xs" wrap="nowrap">
                {newEntryCount > 0 && (
                    <Button
                        className={classes.newEntriesChip}
                        leftSection={
                            <IconArrowUp aria-hidden="true" size={12} />
                        }
                        onClick={onShowNewEntries}
                        size="compact-xs"
                        variant="light"
                    >
                        {newEntryCount.toLocaleString()} new{' '}
                        {newEntryCount === 1 ? 'entry' : 'entries'}
                    </Button>
                )}
                <SortMenu state={state} />
                {refreshing && (
                    <Loader aria-label="Refreshing entries" size="xs" />
                )}
            </Group>
        </header>
    );
});
