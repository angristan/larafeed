import {
    Anchor,
    Modal,
    NativeSelect,
    SegmentedControl,
    Text,
    TextInput,
} from '@mantine/core';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';

import type { ReaderCategoryList } from '../../api/reader';
import type {
    CreateSubscriptionResult,
    FeedDiscoveryCandidate,
} from '../../api/subscriptions';
import { buildAddFeedBookmarklet } from '../../bookmarklet';
import {
    createCategoryMutationOptions,
    createSubscriptionMutationOptions,
} from '../../queries/subscriptions';
import { notifyDone } from './actionNotifications';
import { FeedCandidateSelector } from './FeedCandidateSelector';
import { ModalActions } from './ModalActions';

export function FeedCategoryFields({
    categories,
    categorySelection,
    categoryName,
    onCategorySelectionChange,
    onCategoryNameChange,
}: {
    readonly categories: ReaderCategoryList['categories'];
    readonly categorySelection: string;
    readonly categoryName: string;
    readonly onCategorySelectionChange: (value: string) => void;
    readonly onCategoryNameChange: (value: string) => void;
}) {
    return (
        <>
            <NativeSelect
                data={[
                    ...categories.map((category) => ({
                        value: String(category.id),
                        label: category.name,
                    })),
                    {
                        value: 'new',
                        label: 'Create new category',
                    },
                ]}
                label="Category"
                mt="md"
                onChange={(event) =>
                    onCategorySelectionChange(event.currentTarget.value)
                }
                value={categorySelection}
            />
            {categorySelection === 'new' && (
                <TextInput
                    data-autofocus={categories.length === 0}
                    label="New category name"
                    mt="sm"
                    onChange={(event) =>
                        onCategoryNameChange(event.currentTarget.value)
                    }
                    placeholder="Tech"
                    value={categoryName}
                />
            )}
        </>
    );
}

export function AddFeedModal({
    opened,
    close,
    categories,
    categoriesPending,
    initialFeedUrl,
}: {
    readonly opened: boolean;
    readonly close: () => void;
    readonly categories: ReaderCategoryList['categories'];
    readonly categoriesPending: boolean;
    readonly initialFeedUrl?: string;
}) {
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const addFeed = useMutation(createSubscriptionMutationOptions(queryClient));
    const addCategory = useMutation(createCategoryMutationOptions(queryClient));
    const [view, setView] = useState('new_feed');
    const [feedUrl, setFeedUrl] = useState(initialFeedUrl ?? '');
    const [categorySelection, setCategorySelection] = useState(
        categoriesPending
            ? ''
            : categories[0] === undefined
              ? 'new'
              : String(categories[0].id),
    );
    const [categoryName, setCategoryName] = useState('');
    const [feedCandidates, setFeedCandidates] = useState<
        readonly FeedDiscoveryCandidate[] | null
    >(null);

    useEffect(() => {
        if (categorySelection === '' && !categoriesPending) {
            setCategorySelection(
                categories[0] === undefined ? 'new' : String(categories[0].id),
            );
        }
    }, [categories, categoriesPending, categorySelection]);

    useEffect(() => {
        if (opened && initialFeedUrl !== undefined) {
            setFeedUrl(initialFeedUrl);
        }
    }, [initialFeedUrl, opened]);

    // React sanitizes javascript: href props. Set this trusted,
    // application-generated bookmarklet directly so it remains draggable.
    // A callback ref runs whenever the modal mounts the link, which an
    // effect keyed on `opened` can miss while the modal is still mounting.
    const setBookmarkletHref = useCallback((node: HTMLAnchorElement | null) => {
        node?.setAttribute(
            'href',
            buildAddFeedBookmarklet(window.location.origin),
        );
    }, []);

    const closeAndReset = () => {
        addFeed.reset();
        addCategory.reset();
        setFeedCandidates(null);
        close();
    };

    const handleFeedResult = (result: CreateSubscriptionResult) => {
        if (result.kind === 'selection_required') {
            setFeedCandidates(result.candidates);
            return;
        }
        notifyDone(
            `Added ${result.subscription.customFeedName ?? result.subscription.feedName}`,
        );
        closeAndReset();
        void navigate(
            `/feeds?feed=${result.subscription.feedId}&filter=all&order_by=published_at`,
        );
    };

    const submitFeedUrl = (url: string) => {
        const category =
            categorySelection === 'new'
                ? { categoryName: categoryName.trim() }
                : { categoryId: Number(categorySelection) };
        if (
            ('categoryName' in category && category.categoryName === '') ||
            ('categoryId' in category &&
                !Number.isSafeInteger(category.categoryId))
        ) {
            return;
        }
        addFeed.mutate(
            { feedUrl: url, ...category },
            { onSuccess: handleFeedResult },
        );
    };

    const submitFeed = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (feedUrl.trim() === '') return;
        const normalizedUrl = /^(http|https):\/\//.test(feedUrl.trim())
            ? feedUrl.trim()
            : `https://${feedUrl.trim()}`;
        submitFeedUrl(normalizedUrl);
    };

    const submitCategory = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const name = categoryName.trim();
        if (name === '') return;
        addCategory.mutate(
            { name },
            {
                onSuccess: () => {
                    notifyDone(`Added the ${name} category`);
                    setCategoryName('');
                    closeAndReset();
                },
            },
        );
    };

    const choosingCandidate = view === 'new_feed' && feedCandidates !== null;

    return (
        <Modal
            onClose={closeAndReset}
            opened={opened}
            title={
                choosingCandidate
                    ? 'Choose a feed'
                    : view === 'new_feed'
                      ? 'Add feed'
                      : 'New category'
            }
        >
            {choosingCandidate ? (
                <FeedCandidateSelector
                    candidates={feedCandidates}
                    error={addFeed.error}
                    isPending={addFeed.isPending}
                    onBack={() => {
                        setFeedCandidates(null);
                        addFeed.reset();
                    }}
                    onSubmit={submitFeedUrl}
                />
            ) : (
                <>
                    <SegmentedControl
                        aria-label="What to add"
                        data={[
                            { value: 'new_feed', label: 'Feed' },
                            { value: 'new_category', label: 'Category' },
                        ]}
                        fullWidth
                        mb="md"
                        onChange={setView}
                        size="sm"
                        value={view}
                    />
                    {view === 'new_feed' ? (
                        <form onSubmit={submitFeed}>
                            <TextInput
                                data-autofocus
                                description="A website or feed address. Larafeed finds the feed."
                                error={addFeed.error?.message}
                                label="Feed URL"
                                onChange={(event) =>
                                    setFeedUrl(event.currentTarget.value)
                                }
                                placeholder="https://blog.cloudflare.com/rss/"
                                value={feedUrl}
                            />
                            <FeedCategoryFields
                                categories={categories}
                                categoryName={categoryName}
                                categorySelection={categorySelection}
                                onCategoryNameChange={setCategoryName}
                                onCategorySelectionChange={setCategorySelection}
                            />
                            <Text c="dimmed" mt="md" size="xs">
                                Drag{' '}
                                <Anchor inherit ref={setBookmarkletHref}>
                                    Add to Larafeed
                                </Anchor>{' '}
                                to your bookmarks bar to add the site you are
                                on.
                            </Text>
                            <ModalActions
                                onCancel={closeAndReset}
                                submitDisabled={
                                    addFeed.isPending ||
                                    feedUrl.trim() === '' ||
                                    categorySelection === '' ||
                                    (categorySelection === 'new' &&
                                        categoryName.trim() === '')
                                }
                                submitLabel="Add feed"
                                submitLoading={addFeed.isPending}
                            />
                        </form>
                    ) : (
                        <form onSubmit={submitCategory}>
                            <TextInput
                                data-autofocus
                                error={addCategory.error?.message}
                                label="Category name"
                                onChange={(event) =>
                                    setCategoryName(event.currentTarget.value)
                                }
                                placeholder="Tech"
                                value={categoryName}
                            />
                            <ModalActions
                                onCancel={closeAndReset}
                                submitDisabled={
                                    addCategory.isPending ||
                                    categoryName.trim() === ''
                                }
                                submitLabel="Create category"
                                submitLoading={addCategory.isPending}
                            />
                        </form>
                    )}
                </>
            )}
        </Modal>
    );
}
