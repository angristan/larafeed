import {
    AppShell,
    Group,
    NavLink,
    ScrollArea,
    Stack,
    type StackProps,
    Text,
    Title,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import {
    IconAdjustmentsHorizontal,
    IconFileImport,
    IconKey,
    IconPlugConnected,
    IconShieldLock,
    IconUserCircle,
    IconUsers,
} from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useEffect } from 'react';
import { Link, useLocation } from 'react-router';

import { authSessionQueryOptions } from '../queries/auth';
import {
    type ApplicationPage as ActivePage,
    ApplicationHeader,
} from './ApplicationHeader';
import classes from './ApplicationPage.module.css';

interface ApplicationPageProps {
    readonly activePage: ActivePage;
    readonly children: ReactNode;
    readonly settingsNavigation?: boolean;
    readonly sidebar?: ReactNode;
    readonly pageTitle?: string;
}

interface ApplicationContentProps {
    /** Page-level actions, shown at the right of the title. */
    readonly actions?: ReactNode;
    readonly children: ReactNode;
    /** Only for a rule or limit the title does not already say. */
    readonly description?: ReactNode;
    readonly gap?: StackProps['gap'];
    readonly title: string;
}

function ApplicationContentLayout({
    actions,
    children,
    compact,
    description,
    gap = 'xl',
    title,
}: ApplicationContentProps & { readonly compact: boolean }) {
    return (
        <Stack
            className={`${classes.content} ${
                compact ? classes.settingsContent : ''
            }`}
            gap={gap}
        >
            <header className={classes.contentHeader}>
                <div className={classes.contentHeading}>
                    <Title className={classes.pageTitle} order={1}>
                        {title}
                    </Title>
                    {description !== undefined && (
                        <Text className={classes.pageDescription}>
                            {description}
                        </Text>
                    )}
                </div>
                {actions !== undefined && (
                    <div className={classes.contentActions}>{actions}</div>
                )}
            </header>
            {children}
        </Stack>
    );
}

export function ApplicationContent(props: ApplicationContentProps) {
    return <ApplicationContentLayout {...props} compact={false} />;
}

export function ApplicationSettingsContent(props: ApplicationContentProps) {
    return <ApplicationContentLayout {...props} compact />;
}

/**
 * One section of a page: separated from the one above by a rule, not
 * drawn as a box (DESIGN.md).
 */
export function ApplicationWorkSurface({
    children,
}: {
    readonly children: ReactNode;
}) {
    return <section className={classes.section}>{children}</section>;
}

/** A section heading with an optional description and trailing actions. */
export function ApplicationSectionHeader({
    actions,
    description,
    title,
}: {
    readonly actions?: ReactNode;
    readonly description?: ReactNode;
    readonly title: ReactNode;
}) {
    return (
        <div className={classes.sectionHeader}>
            <div className={classes.contentHeading}>
                <Title order={2}>{title}</Title>
                {description !== undefined && (
                    <Text className={classes.sectionDescription}>
                        {description}
                    </Text>
                )}
            </div>
            {actions !== undefined && (
                <div className={classes.contentActions}>{actions}</div>
            )}
        </div>
    );
}

export interface ApplicationSummaryItem {
    readonly label: string;
    readonly value: ReactNode;
    /** `failure` draws the value in the failure color. */
    readonly tone?: 'failure';
}

/**
 * A line of headline numbers, read left to right: "29 feeds · 22 healthy
 * · 6 failing". Replaces metric tiles (DESIGN.md).
 */
export function ApplicationSummary({
    items,
    label,
}: {
    readonly items: readonly ApplicationSummaryItem[];
    readonly label: string;
}) {
    return (
        <dl aria-label={label} className={classes.summary}>
            {items.map((item) => (
                <div
                    className={classes.summaryItem}
                    data-tone={item.tone}
                    key={item.label}
                >
                    <dt className={classes.summaryLabel}>{item.label}</dt>
                    <dd className={classes.summaryValue}>{item.value}</dd>
                </div>
            ))}
        </dl>
    );
}

export function ApplicationSidebarHeader({
    action,
    children,
    description,
    title,
}: {
    readonly action?: ReactNode;
    readonly children?: ReactNode;
    readonly description?: ReactNode;
    readonly title: string;
}) {
    return (
        <AppShell.Section className={classes.sidebarHeader}>
            <Group justify="space-between" wrap="nowrap">
                <Stack gap={2}>
                    <Text className={classes.sidebarTitle}>{title}</Text>
                    {description !== undefined && (
                        <Text className={classes.sidebarDescription}>
                            {description}
                        </Text>
                    )}
                </Stack>
                {action}
            </Group>
            {children}
        </AppShell.Section>
    );
}

export function ApplicationSidebarNavigation({
    children,
}: {
    readonly children: ReactNode;
}) {
    return (
        <AppShell.Section
            className={classes.sidebarNavigation}
            component={ScrollArea}
            grow
        >
            <Stack gap={4}>{children}</Stack>
        </AppShell.Section>
    );
}

function SettingsNavigation({
    onNavigate,
}: {
    readonly onNavigate: () => void;
}) {
    const location = useLocation();
    const session = useQuery(authSessionQueryOptions);
    const isAdmin =
        session.data?.authenticated === true && session.data.user.isAdmin;
    const items = [
        {
            to: '/settings/security#profile',
            active:
                location.pathname === '/settings/security' &&
                location.hash !== '#security',
            label: 'Profile',
            icon: IconUserCircle,
        },
        {
            to: '/settings/security#security',
            active:
                location.pathname === '/settings/security' &&
                location.hash === '#security',
            label: 'Security',
            icon: IconShieldLock,
        },
        {
            to: '/settings/appearance',
            active: location.pathname === '/settings/appearance',
            label: 'Appearance',
            icon: IconAdjustmentsHorizontal,
        },
        {
            to: '/settings/app-tokens',
            active: location.pathname === '/settings/app-tokens',
            label: 'App tokens',
            icon: IconKey,
        },
        {
            to: '/settings/mcp',
            active: location.pathname === '/settings/mcp',
            label: 'MCP',
            icon: IconPlugConnected,
        },
        {
            to: '/settings/opml',
            active: location.pathname === '/settings/opml',
            label: 'Import & export',
            icon: IconFileImport,
        },
        ...(isAdmin
            ? [
                  {
                      to: '/admin/users',
                      active: location.pathname === '/admin/users',
                      label: 'Administration',
                      icon: IconUsers,
                  },
              ]
            : []),
    ];

    return (
        <>
            <ApplicationSidebarHeader title="Settings" />
            <ApplicationSidebarNavigation>
                {items.map((item) => {
                    const Icon = item.icon;
                    return (
                        <NavLink
                            key={item.to}
                            active={item.active}
                            component={Link}
                            label={item.label}
                            leftSection={
                                <Icon
                                    aria-hidden="true"
                                    size={16}
                                    stroke={1.5}
                                />
                            }
                            onClick={onNavigate}
                            to={item.to}
                        />
                    );
                })}
            </ApplicationSidebarNavigation>
        </>
    );
}

export function ApplicationPage({
    activePage,
    children,
    settingsNavigation = false,
    sidebar,
    pageTitle,
}: ApplicationPageProps) {
    const [navbarOpened, navbar] = useDisclosure(false);
    const resolvedTitle =
        pageTitle ??
        (
            {
                reader: 'Reader',
                subscriptions: 'Subscriptions',
                charts: 'Charts',
                settings: 'Settings',
            } satisfies Record<ActivePage, string>
        )[activePage];

    useEffect(() => {
        document.title = `${resolvedTitle} - Larafeed`;
        return () => {
            document.title = 'Larafeed';
        };
    }, [resolvedTitle]);
    const hasSidebar = settingsNavigation || sidebar !== undefined;
    const resolvedSidebar = hasSidebar
        ? (sidebar ?? <SettingsNavigation onNavigate={navbar.close} />)
        : undefined;

    return (
        <AppShell
            header={{ height: { base: 52, sm: 0 } }}
            navbar={{
                width: {
                    base: 'min(88vw, 320px)',
                    // 56px rail + 1px line, plus a 240px context pane.
                    sm: hasSidebar ? 297 : 57,
                },
                breakpoint: 'sm',
                collapsed: { mobile: !hasSidebar || !navbarOpened },
            }}
            padding={{ base: 'md', sm: 'lg' }}
        >
            <ApplicationHeader
                activePage={activePage}
                hasSidebar={hasSidebar}
                navbarOpened={navbarOpened}
                onNavbarToggle={navbar.toggle}
                sidebar={resolvedSidebar}
                sidebarLabel={
                    settingsNavigation ? 'Settings navigation' : undefined
                }
            />
            <AppShell.Main className={classes.main}>{children}</AppShell.Main>
        </AppShell>
    );
}
