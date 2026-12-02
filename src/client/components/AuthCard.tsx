import { Stack, type StackProps, Text, Title } from '@mantine/core';
import type { PropsWithChildren, ReactElement } from 'react';
import ApplicationLogo from './ApplicationLogo';
import classes from './AuthCard.module.css';

interface AuthCardProps extends PropsWithChildren {
    readonly title: string;
    readonly description: string;
    readonly gap?: StackProps['gap'];
}

/**
 * A page with one task, such as signing in: the logo, a title in the
 * reading face, one sentence, then the action. No card around it.
 */
export function AuthCard({
    title,
    description,
    children,
    gap = 'md',
}: AuthCardProps): ReactElement {
    return (
        <main className={classes.canvas}>
            <div className={classes.column}>
                <ApplicationLogo
                    aria-hidden="true"
                    className={classes.logo}
                    width={36}
                />
                <div className={classes.heading}>
                    <Title className={classes.title} order={1}>
                        {title}
                    </Title>
                    <Text className={classes.description}>{description}</Text>
                </div>
                <Stack gap={gap}>{children}</Stack>
            </div>
        </main>
    );
}
