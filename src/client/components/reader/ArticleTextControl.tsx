import {
    ActionIcon,
    Popover,
    SegmentedControl,
    Stack,
    Text,
    Tooltip,
} from '@mantine/core';
import { IconTypography } from '@tabler/icons-react';
import { useId } from 'react';

import {
    type ArticleTextSettings,
    useArticleTextSettings,
} from '../../readerPreferences';
import classes from './Reader.module.css';

function Setting<Value extends string>({
    data,
    label,
    onChange,
    value,
}: {
    readonly data: { readonly value: Value; readonly label: string }[];
    readonly label: string;
    readonly onChange: (value: Value) => void;
    readonly value: Value;
}) {
    const id = useId();
    return (
        <Stack gap={6}>
            <Text c="dimmed" fw={600} id={id} size="xs">
                {label}
            </Text>
            <SegmentedControl<Value>
                aria-labelledby={id}
                data={data}
                fullWidth
                onChange={onChange}
                size="xs"
                value={value}
            />
        </Stack>
    );
}

/** The article view's "Aa" button: typeface, text size and line width. */
export function ArticleTextControl() {
    const [settings, setSettings] = useArticleTextSettings();
    const update = (change: Partial<ArticleTextSettings>) =>
        setSettings((current) => ({ ...current, ...change }));

    return (
        <Popover position="bottom-end" shadow="sm" width={232} withinPortal>
            <Popover.Target>
                <Tooltip label="Text settings">
                    <ActionIcon
                        aria-label="Text settings"
                        color="gray"
                        size={36}
                        variant="subtle"
                    >
                        <IconTypography size={16} stroke={2} />
                    </ActionIcon>
                </Tooltip>
            </Popover.Target>
            <Popover.Dropdown className={classes.textSettings}>
                <Stack gap="sm">
                    <Setting
                        data={[
                            { value: 'sans', label: 'Sans' },
                            { value: 'serif', label: 'Serif' },
                        ]}
                        label="Typeface"
                        onChange={(typeface) => update({ typeface })}
                        value={settings.typeface}
                    />
                    <Setting
                        data={[
                            { value: 'small', label: 'Small' },
                            { value: 'medium', label: 'Medium' },
                            { value: 'large', label: 'Large' },
                        ]}
                        label="Size"
                        onChange={(size) => update({ size })}
                        value={settings.size}
                    />
                    <Setting
                        data={[
                            { value: 'narrow', label: 'Narrow' },
                            { value: 'medium', label: 'Medium' },
                            { value: 'wide', label: 'Wide' },
                        ]}
                        label="Line width"
                        onChange={(width) => update({ width })}
                        value={settings.width}
                    />
                </Stack>
            </Popover.Dropdown>
        </Popover>
    );
}
