import { describe, expect, it, vi } from 'vitest';

import {
    operationNames,
    recordHandledFailure,
    spanNames,
    traceOperation,
} from './observability';

describe('native operation tracing', () => {
    it('returns the operation result', async () => {
        await expect(
            traceOperation(operationNames.faviconCron, async () => 'done'),
        ).resolves.toBe('done');
    });

    it('logs one bounded event and preserves failures', async () => {
        const log = vi
            .spyOn(console, 'error')
            .mockImplementation(() => undefined);
        const failure = new Error('private upstream details');

        await expect(
            traceOperation(operationNames.opmlCron, async () => {
                throw failure;
            }),
        ).rejects.toBe(failure);

        expect(log).toHaveBeenCalledWith({
            message: 'app.opml.cron failed: Error',
            event: 'app.operation.failed',
            operation: operationNames.opmlCron,
            outcome: 'failed',
            'app.trigger': 'scheduled',
            'app.failure.class': 'Error',
        });
        expect(JSON.stringify(log.mock.calls)).not.toContain(failure.message);
        log.mockRestore();
    });

    it('records handled failures without raw errors', () => {
        const error = vi
            .spyOn(console, 'error')
            .mockImplementation(() => undefined);
        const warn = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);

        recordHandledFailure(
            spanNames.faviconAssetPersist,
            {
                'app.feed.id': 17,
                'app.private': 'https://private.example/token?secret=yes',
                'app.unbounded': 'x'.repeat(129),
            },
            {
                errorClass: 'FaviconAssetCandidateError',
                stage: 'transform',
                retryable: true,
            },
        );

        expect(error).toHaveBeenCalledWith({
            message:
                'app.favicon.asset.persist failed: FaviconAssetCandidateError',
            event: 'app.operation.failed',
            operation: spanNames.faviconAssetPersist,
            outcome: 'failed',
            'app.feed.id': 17,
            'app.failure.class': 'FaviconAssetCandidateError',
            'app.failure.stage': 'transform',
            'app.failure.retryable': true,
        });
        const recorded = JSON.stringify([error.mock.calls, warn.mock.calls]);
        expect(recorded).not.toContain('private');
        expect(recorded).not.toContain('secret');
        expect(recorded).not.toContain('x'.repeat(129));
        error.mockRestore();
        warn.mockRestore();
    });

    it('names the failure cause in the message without unsafe text', () => {
        const error = vi
            .spyOn(console, 'error')
            .mockImplementation(() => undefined);

        recordHandledFailure(
            spanNames.jobFailure,
            { 'app.feed.id': 171 },
            { errorClass: 'FeedHttpError', httpStatus: 403 },
        );
        recordHandledFailure(
            spanNames.jobFailure,
            { 'app.feed.id': 78 },
            { errorClass: 'https://private.example/?secret=yes' },
        );

        const messages = error.mock.calls.map(
            ([entry]) => (entry as { message: string }).message,
        );
        expect(messages).toEqual([
            'app.job.failure failed: FeedHttpError (HTTP 403)',
            'app.job.failure failed: Unknown',
        ]);
        error.mockRestore();
    });
});
