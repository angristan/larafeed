import { useState } from 'react';

import classes from './Reader.module.css';

interface FeedFaviconProps {
    readonly src: string | null;
    readonly isDark: boolean | null;
    /** The feed's display name. A feed without a usable icon shows its initial. */
    readonly name: string;
    readonly size?: number;
}

export function feedInitial(name: string): string {
    return /[\p{L}\p{N}]/u.exec(name)?.[0].toLocaleUpperCase() ?? '#';
}

/**
 * Every feed icon in the app: the same square frame everywhere, the feed's
 * initial when it has no icon or the image fails, and a light tile behind
 * dark icons in dark mode.
 */
export function FeedFavicon({
    src,
    isDark,
    name,
    size = 18,
}: FeedFaviconProps) {
    const [failedSrc, setFailedSrc] = useState<string | null>(null);
    const showImage = src !== null && src !== failedSrc;

    return (
        <span
            aria-hidden="true"
            className={classes.favicon}
            data-dark={(showImage && isDark === true) || undefined}
            data-fallback={!showImage || undefined}
            style={{
                width: size,
                height: size,
                fontSize: Math.round(size * 0.6),
            }}
        >
            {showImage ? (
                <img
                    alt=""
                    height={size}
                    loading="lazy"
                    onError={() => setFailedSrc(src)}
                    src={src}
                    width={size}
                />
            ) : (
                feedInitial(name)
            )}
        </span>
    );
}
