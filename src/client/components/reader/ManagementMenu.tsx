import { ActionIcon, Badge, Menu } from '@mantine/core';
import { IconDots } from '@tabler/icons-react';
import type { ReactNode } from 'react';

import classes from './ReaderSidebar.module.css';

/**
 * The "…" menu of a sidebar feed or category, also used in the entry
 * toolbar. Sidebar rows show the unread count in place of the trigger until
 * the row is hovered.
 */
export function ManagementMenu({
    label,
    unreadCount,
    trigger = 'inline',
    children,
}: {
    readonly label: string;
    readonly unreadCount?: number;
    // 'inline' fits the compact sidebar rows; 'toolbar' matches the
    // full-size icon buttons in the entry detail toolbar.
    readonly trigger?: 'inline' | 'toolbar';
    readonly children: ReactNode;
}) {
    const toolbar = trigger === 'toolbar';

    return (
        <div className={classes.managementControl}>
            {unreadCount !== undefined && unreadCount > 0 && (
                <Badge
                    aria-hidden="true"
                    className={`${classes.mainLinkBadge} ${classes.managementCount}`}
                    size="sm"
                    variant="default"
                >
                    {unreadCount.toLocaleString()}
                </Badge>
            )}
            <Menu
                classNames={{
                    dropdown: classes.managementMenuDropdown,
                    item: classes.managementMenuItem,
                    label: classes.managementMenuLabel,
                }}
                offset={8}
                position={toolbar ? 'bottom-end' : 'right-start'}
                shadow="md"
                width={192}
            >
                <Menu.Target>
                    <ActionIcon
                        aria-label={label}
                        className={
                            toolbar
                                ? undefined
                                : `${classes.feedMenuIcon} ${unreadCount === undefined ? '' : classes.managementMenuTarget}`
                        }
                        color="gray"
                        size={toolbar ? 36 : 'xs'}
                        type="button"
                        variant={toolbar ? 'subtle' : undefined}
                    >
                        <IconDots
                            aria-hidden="true"
                            size={toolbar ? 15 : 13}
                            stroke={toolbar ? 2 : 1.7}
                        />
                    </ActionIcon>
                </Menu.Target>
                <Menu.Dropdown>{children}</Menu.Dropdown>
            </Menu>
        </div>
    );
}
