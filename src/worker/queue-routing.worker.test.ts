import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';

import worker from './index';

const batch = (queue: string) => {
    const message = {
        id: 'unknown-message',
        timestamp: new Date(),
        body: { operationId: 'unknown-operation' },
        attempts: 1,
        ack: vi.fn(),
        retry: vi.fn(),
    } as unknown as Message<unknown>;

    return {
        message,
        batch: {
            queue,
            messages: [message],
            ackAll: vi.fn(),
            retryAll: vi.fn(),
        } as unknown as MessageBatch<{ readonly operationId: string }>,
    };
};

describe('Queue routing', () => {
    it.each([
        'foreign-favicon-refresh',
        // Feed refreshes run as a Workflow now.
        'larafeed-test-feed-refresh',
        'larafeed-test-favicon-refresh-dlq',
    ])('rejects unknown or retired Queue name %s', async (queue) => {
        const item = batch(queue);

        await expect(worker.queue(item.batch, env)).rejects.toThrow(
            'Unknown Queue binding',
        );
        expect(item.message.ack).not.toHaveBeenCalled();
    });

    it('rejects a blank configured Queue name before dispatch', async () => {
        const item = batch('');

        await expect(
            worker.queue(item.batch, {
                ...env,
                FAVICON_REFRESH_QUEUE_NAME: '',
            }),
        ).rejects.toThrow('Invalid Queue configuration');
        expect(item.message.ack).not.toHaveBeenCalled();
    });
});
