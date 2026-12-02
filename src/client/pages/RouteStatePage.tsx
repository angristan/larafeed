import { Button, Group } from '@mantine/core';
import { IconArrowLeft, IconHome, IconRefresh } from '@tabler/icons-react';
import {
    isRouteErrorResponse,
    Link,
    useNavigate,
    useRevalidator,
    useRouteError,
} from 'react-router';

import { AuthCard } from '../components/AuthCard';
import { useDocumentTitle } from '../documentTitle';

export interface RouteErrorDescription {
    readonly title: string;
    readonly message: string;
}

export function describeRouteError(error: unknown): RouteErrorDescription {
    if (isRouteErrorResponse(error)) {
        return {
            title:
                error.status === 404
                    ? 'Page not found'
                    : `Request failed (${error.status})`,
            message:
                error.status === 404
                    ? 'The requested page does not exist.'
                    : 'The request could not be completed.',
        };
    }

    if (error instanceof Error) {
        return {
            title: 'Something went wrong',
            message: 'The page could not be loaded.',
        };
    }

    return {
        title: 'Something went wrong',
        message: 'The page could not be loaded.',
    };
}

function BackAndHomeActions({
    primary,
}: {
    readonly primary: 'home' | 'none';
}) {
    const navigate = useNavigate();

    return (
        <>
            <Button
                component={Link}
                leftSection={<IconHome aria-hidden="true" size={16} />}
                to="/feeds"
                variant={primary === 'home' ? 'filled' : 'default'}
            >
                Back to reader
            </Button>
            <Button
                color="gray"
                leftSection={<IconArrowLeft aria-hidden="true" size={16} />}
                onClick={() => void navigate(-1)}
                variant="subtle"
            >
                Go back
            </Button>
        </>
    );
}

export function RouteErrorPage() {
    const description = describeRouteError(useRouteError());
    const revalidator = useRevalidator();
    useDocumentTitle(description.title);

    return (
        <AuthCard description={description.message} title={description.title}>
            <Group gap="xs">
                <Button
                    leftSection={<IconRefresh aria-hidden="true" size={16} />}
                    loading={revalidator.state !== 'idle'}
                    onClick={() => revalidator.revalidate()}
                    variant="filled"
                >
                    Retry
                </Button>
                <BackAndHomeActions primary="none" />
            </Group>
        </AuthCard>
    );
}

export function NotFoundPage() {
    useDocumentTitle('Page not found');

    return (
        <AuthCard
            description="This address does not match a Larafeed page."
            title="Page not found"
        >
            <Group gap="xs">
                <BackAndHomeActions primary="home" />
            </Group>
        </AuthCard>
    );
}
