import type { ChartData } from '../../api/charts';

export const formatCount = (value: number) =>
    Number.isFinite(value) ? Number(value).toLocaleString() : '–';
export const formatRate = (value: number) =>
    Number.isFinite(value) ? Number(value).toFixed(1) : '–';
export const formatPercent = (value: number | null) =>
    `${(value ?? 0).toFixed(1)}%`;

export const formatDate = (date: string) =>
    new Date(`${date}T00:00:00.000Z`).toLocaleDateString('en-US', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: 'UTC',
    });

export const formatShortDate = (date: string) =>
    new Date(`${date}T00:00:00.000Z`).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
    });

export function formatWindow({
    startDate,
    endDate,
}: ChartData['window']): string {
    const year = (date: string) => date.slice(0, 4);
    const withYear = (date: string) =>
        `${formatShortDate(date)}, ${year(date)}`;
    return year(startDate) === year(endDate)
        ? `${formatShortDate(startDate)} – ${withYear(endDate)}`
        : `${withYear(startDate)} – ${withYear(endDate)}`;
}
