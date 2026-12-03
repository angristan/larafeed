import type { ReactNode, PointerEvent as ReactPointerEvent } from 'react';

import {
    ApplicationSectionHeader,
    ApplicationWorkSurface,
} from '../../components/ApplicationPage';
import classes from '../ChartsPage.module.css';

export interface ChartSeries {
    readonly name: string;
    readonly label: string;
    readonly color: string;
}

// Each measure keeps one chart token on every chart and heatmap (DESIGN.md):
// received is neutral, read is slate, favorites are amber. Single-measure
// lines are ink, and refresh failures are rust.
export const seriesColor = {
    received: 'var(--ds-chart-1)',
    read: 'var(--ds-chart-2)',
    saved: 'var(--ds-chart-3)',
    line: 'var(--ds-ink)',
    failure: 'var(--ds-rust)',
} as const;

export function heatmapRamp(color: string): string[] {
    return [30, 55, 80, 100].map((share) =>
        share === 100
            ? color
            : `color-mix(in srgb, ${color} ${share}%, var(--ds-paper))`,
    );
}

export function SeriesKey({
    series,
}: {
    readonly series: readonly ChartSeries[];
}) {
    return (
        <ul aria-label="Series" className={classes.seriesKey}>
            {series.map((item) => (
                <li key={item.name}>
                    <span
                        aria-hidden="true"
                        className={classes.swatch}
                        style={{ background: item.color }}
                    />
                    {item.label}
                </li>
            ))}
        </ul>
    );
}

export function HeatmapKey({ color }: { readonly color: string }) {
    return (
        <div aria-hidden="true" className={classes.seriesKey}>
            <span>Less</span>
            {heatmapRamp(color).map((shade) => (
                <span
                    className={classes.swatch}
                    key={shade}
                    style={{ background: shade }}
                />
            ))}
            <span>More</span>
        </div>
    );
}

// Keeps the chart tooltip next to the pointer, and flips it above the
// pointer near the bottom of the chart.
function trackTooltip(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType !== 'mouse') return;
    const region = event.currentTarget;
    const tooltip = region.querySelector<HTMLElement>(
        '.recharts-tooltip-wrapper',
    );
    if (tooltip === null) return;
    const regionBounds = region.getBoundingClientRect();
    const pointerY = event.clientY - regionBounds.top;
    const tooltipHeight = Math.max(tooltip.offsetHeight, 140);
    const below = pointerY + tooltipHeight + 20;
    const top =
        below > regionBounds.height
            ? pointerY - tooltipHeight - 12
            : pointerY + 12;
    region.style.setProperty('--chart-tooltip-y', `${Math.max(8, top)}px`);
}

/** A titled card around one chart, with an optional key and footer. */
export function ChartSection({
    children,
    detail,
    footer,
    keySeries,
    title,
}: {
    readonly children: ReactNode;
    readonly detail?: string;
    readonly footer?: ReactNode;
    readonly keySeries?: ReactNode;
    readonly title: string;
}) {
    return (
        <ApplicationWorkSurface>
            <ApplicationSectionHeader
                actions={keySeries}
                description={detail}
                title={title}
            />
            <div className={classes.chartBody} onPointerMove={trackTooltip}>
                {children}
            </div>
            {footer}
        </ApplicationWorkSurface>
    );
}
