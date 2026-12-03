import { ActionIcon, CopyButton, Tooltip } from '@mantine/core';
import { IconCheck, IconCopy } from '@tabler/icons-react';

import classes from '../AdminUsersPage.module.css';

export function CopyLink({
    label,
    url,
}: {
    readonly label: string;
    readonly url: string;
}) {
    return (
        <span className={classes.copyLink}>
            <code className={classes.machineValue}>{url}</code>
            <CopyButton timeout={1500} value={url}>
                {({ copied, copy }) => (
                    <Tooltip label={copied ? 'Copied' : 'Copy'} withArrow>
                        <ActionIcon
                            aria-label={label}
                            onClick={copy}
                            size="sm"
                            variant="subtle"
                        >
                            {copied ? (
                                <IconCheck aria-hidden="true" size={14} />
                            ) : (
                                <IconCopy aria-hidden="true" size={14} />
                            )}
                        </ActionIcon>
                    </Tooltip>
                )}
            </CopyButton>
        </span>
    );
}
