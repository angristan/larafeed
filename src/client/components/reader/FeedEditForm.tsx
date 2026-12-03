import {
    ActionIcon,
    Alert,
    Button,
    Group,
    NativeSelect,
    Text,
    TextInput,
} from '@mantine/core';
import { modals } from '@mantine/modals';
import { IconPlus, IconTrash } from '@tabler/icons-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';

import type {
    ManagedCategory,
    ManagedSubscription,
    SubscriptionFilterRules,
} from '../../api/subscriptions';
import { updateSubscriptionMutationOptions } from '../../queries/subscriptions';
import { notifyDone } from './actionNotifications';
import { ModalActions } from './ModalActions';

const filterRuleSections = [
    {
        field: 'excludeTitle',
        label: 'Exclude by title',
        buttonText: 'Add title filter',
        placeholder: 'e.g. alpha|beta',
    },
    {
        field: 'excludeContent',
        label: 'Exclude by content',
        buttonText: 'Add content filter',
        placeholder: 'e.g. sponsored',
    },
    {
        field: 'excludeAuthor',
        label: 'Exclude by author',
        buttonText: 'Add author filter',
        placeholder: 'e.g. bot',
    },
] as const;

const cleanPatterns = (patterns: readonly string[]) =>
    patterns.map((pattern) => pattern.trim()).filter(Boolean);

export function FeedEditForm({
    managed,
    categories,
    modalId,
}: {
    readonly managed: ManagedSubscription;
    readonly categories: readonly ManagedCategory[];
    readonly modalId: string;
}) {
    const queryClient = useQueryClient();
    const update = useMutation(updateSubscriptionMutationOptions(queryClient));
    const [customName, setCustomName] = useState(managed.customFeedName ?? '');
    const [categoryId, setCategoryId] = useState(String(managed.categoryId));
    const [filterRules, setFilterRules] = useState<SubscriptionFilterRules>(
        managed.filterRules,
    );
    const updatePatterns = (
        field: keyof SubscriptionFilterRules,
        change: (patterns: readonly string[]) => readonly string[],
    ) => {
        setFilterRules((current) => ({
            ...current,
            [field]: change(current[field]),
        }));
    };

    const submitEdit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const nextCategoryId = Number(categoryId);
        if (!Number.isSafeInteger(nextCategoryId)) return;
        update.mutate(
            {
                feedId: managed.feedId,
                categoryId: nextCategoryId,
                customFeedName: customName.trim() || null,
                filterRules: {
                    excludeTitle: cleanPatterns(filterRules.excludeTitle),
                    excludeContent: cleanPatterns(filterRules.excludeContent),
                    excludeAuthor: cleanPatterns(filterRules.excludeAuthor),
                },
            },
            {
                onSuccess: () => {
                    notifyDone('Feed settings saved');
                    modals.close(modalId);
                },
            },
        );
    };

    return (
        <form onSubmit={submitEdit}>
            <TextInput
                data-autofocus
                description="Leave empty to use the feed's own name."
                label="Feed name"
                maxLength={255}
                onChange={(event) => setCustomName(event.currentTarget.value)}
                placeholder={managed.feedName}
                value={customName}
            />
            <NativeSelect
                data={categories.map((category) => ({
                    value: String(category.id),
                    label: category.name,
                }))}
                label="Category"
                mt="md"
                onChange={(event) => setCategoryId(event.currentTarget.value)}
                value={categoryId}
            />
            <Text fw={500} mt="lg" size="sm">
                Filter rules
            </Text>
            <Text c="dimmed" mb="xs" size="xs">
                Hide entries that match a pattern. Patterns are regular
                expressions.
            </Text>
            {filterRuleSections.map(({ field, ...section }) => (
                <FilterRuleSection
                    {...section}
                    filters={filterRules[field]}
                    key={field}
                    onAdd={() =>
                        updatePatterns(field, (patterns) => [...patterns, ''])
                    }
                    onRemove={(index) =>
                        updatePatterns(field, (patterns) =>
                            patterns.filter((_, current) => current !== index),
                        )
                    }
                    onUpdate={(index, value) =>
                        updatePatterns(field, (patterns) =>
                            patterns.map((pattern, current) =>
                                current === index ? value : pattern,
                            ),
                        )
                    }
                />
            ))}
            {update.error !== null && (
                <Alert color="red" mt="md">
                    {update.error.message}
                </Alert>
            )}
            <ModalActions
                onCancel={() => modals.close(modalId)}
                submitLabel="Save"
                submitLoading={update.isPending}
            />
        </form>
    );
}

export function FilterRuleSection({
    label,
    placeholder,
    buttonText,
    filters,
    onAdd,
    onRemove,
    onUpdate,
}: {
    readonly label: string;
    readonly placeholder: string;
    readonly buttonText: string;
    readonly filters: readonly string[];
    readonly onAdd: () => void;
    readonly onRemove: (index: number) => void;
    readonly onUpdate: (index: number, value: string) => void;
}) {
    return (
        <>
            <Text fw={500} mt="sm" size="xs">
                {label}
            </Text>
            {filters.map((filter, index) => (
                <Group
                    // biome-ignore lint/suspicious/noArrayIndexKey: Filter patterns do not have stable IDs
                    key={index}
                    align="center"
                    gap="xs"
                    mt="xs"
                >
                    <TextInput
                        aria-label={`${label} pattern ${index + 1}`}
                        onChange={(event) =>
                            onUpdate(index, event.currentTarget.value)
                        }
                        placeholder={placeholder}
                        size="xs"
                        style={{ flex: 1 }}
                        value={filter}
                    />
                    <ActionIcon
                        aria-label={`Remove ${label.toLowerCase()} pattern ${index + 1}`}
                        color="red"
                        onClick={() => onRemove(index)}
                        size="sm"
                        type="button"
                        variant="subtle"
                    >
                        <IconTrash size={14} />
                    </ActionIcon>
                </Group>
            ))}
            <Button
                disabled={filters.length >= 20}
                leftSection={<IconPlus size={14} />}
                mt="xs"
                onClick={onAdd}
                size="xs"
                type="button"
                variant="subtle"
            >
                {buttonText}
            </Button>
        </>
    );
}
