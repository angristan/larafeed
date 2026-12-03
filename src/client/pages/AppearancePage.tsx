import {
    type MantineColorScheme,
    SegmentedControl,
    Stack,
    Text,
    useMantineColorScheme,
} from '@mantine/core';

import {
    ApplicationPage,
    ApplicationSectionHeader,
    ApplicationSettingsContent,
    ApplicationWorkSurface,
} from '../components/ApplicationPage';
import { FeedFavicon } from '../components/reader/FeedFavicon';
import readerClasses from '../components/reader/Reader.module.css';
import { type FeedListDensity, useFeedListDensity } from '../readerPreferences';
import classes from './AppearancePage.module.css';

const colorSchemeOptions: Array<{
    readonly label: string;
    readonly value: MantineColorScheme;
}> = [
    { label: 'Light', value: 'light' },
    { label: 'Dark', value: 'dark' },
    { label: 'System', value: 'auto' },
];

export function ColorSchemeSection() {
    const { colorScheme, setColorScheme } = useMantineColorScheme();

    return (
        <>
            <ApplicationSectionHeader
                description="System follows your device setting. Saved on this device."
                title="Color scheme"
            />
            <SegmentedControl<MantineColorScheme>
                aria-label="Color scheme"
                className={classes.control}
                data={colorSchemeOptions}
                fullWidth
                onChange={setColorScheme}
                value={colorScheme}
            />
        </>
    );
}

const densityOptions: Array<{
    readonly label: string;
    readonly value: FeedListDensity;
}> = [
    { label: 'Compact', value: 'compact' },
    { label: 'Comfortable', value: 'comfortable' },
    { label: 'Spacious', value: 'spacious' },
];

const densityDescriptions: Record<FeedListDensity, string> = {
    compact: 'Shows more entries with tighter spacing.',
    comfortable: 'Balances entry detail and list space.',
    spacious: 'Adds more space between entry details.',
};

const previewEntries = [
    {
        title: 'A calmer way to organize daily reading',
        feed: 'Product Notes',
        time: '12 minutes ago',
        read: false,
        active: false,
    },
    {
        title: 'Building a tiny server for the weekend',
        feed: 'Home Lab Weekly',
        time: '2 hours ago',
        read: false,
        active: true,
    },
    {
        title: 'Running through Paris before sunrise',
        feed: 'Field Journal',
        time: 'yesterday',
        read: true,
        active: false,
    },
] as const;

function FeedListPreview({ density }: { readonly density: FeedListDensity }) {
    return (
        <Stack gap={6}>
            <Text c="dimmed" fw={600} size="xs">
                Preview
            </Text>
            <div
                aria-hidden="true"
                className={`${readerClasses.entryList} ${classes.preview}`}
                data-density={density}
                data-density-preview={density}
            >
                {previewEntries.map((entry) => (
                    <div
                        className={`${readerClasses.entry} ${classes.previewRow} ${
                            entry.active ? readerClasses.activeEntry : ''
                        } ${entry.read ? readerClasses.readEntry : ''}`}
                        key={entry.title}
                    >
                        <span
                            className={readerClasses.unreadMarker}
                            data-read={entry.read || undefined}
                        />
                        <span className={readerClasses.entryCopy}>
                            <span className={readerClasses.entryTitle}>
                                {entry.title}
                            </span>
                            <span className={readerClasses.entryMeta}>
                                <span className={readerClasses.feedMeta}>
                                    <FeedFavicon
                                        isDark={null}
                                        name={entry.feed}
                                        size={16}
                                        src={null}
                                    />
                                    <span>{entry.feed}</span>
                                </span>
                                <time>{entry.time}</time>
                            </span>
                        </span>
                    </div>
                ))}
            </div>
        </Stack>
    );
}

function FeedListSection() {
    const [density, setDensity] = useFeedListDensity();

    return (
        <>
            <ApplicationSectionHeader
                description="Choose how tightly entries are arranged. This setting is saved on this device."
                title="Feed list"
            />
            <Stack gap="lg">
                <Stack gap={6}>
                    <SegmentedControl<FeedListDensity>
                        aria-label="Feed list density"
                        className={classes.control}
                        data={densityOptions}
                        fullWidth
                        onChange={setDensity}
                        value={density}
                    />
                    <Text c="dimmed" size="xs">
                        {densityDescriptions[density]}
                    </Text>
                </Stack>
                <FeedListPreview density={density} />
            </Stack>
        </>
    );
}

export function AppearancePage() {
    return (
        <ApplicationPage
            activePage="settings"
            pageTitle="Appearance"
            settingsNavigation
        >
            <ApplicationSettingsContent title="Appearance">
                <ApplicationWorkSurface>
                    <ColorSchemeSection />
                </ApplicationWorkSurface>
                <ApplicationWorkSurface>
                    <FeedListSection />
                </ApplicationWorkSurface>
            </ApplicationSettingsContent>
        </ApplicationPage>
    );
}
