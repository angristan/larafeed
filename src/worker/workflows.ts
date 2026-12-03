import { Effect } from 'effect';

const alreadyExists = (error: unknown) =>
    error instanceof Error && /already.exists/u.test(error.message);

/**
 * Starts workflow instances. An ID that already exists counts as started
 * before, which is what callers want: the ID names the work. Fails with
 * what the binding threw.
 */
export const startInstances =
    <P>(
        workflow: Pick<Workflow<P>, 'create'>,
        retention: {
            readonly success: WorkflowRetentionDuration;
            readonly error: WorkflowRetentionDuration;
        },
    ) =>
    (starts: readonly { readonly id: string; readonly target: P }[]) =>
        Effect.forEach(
            starts,
            ({ id, target }) =>
                Effect.tryPromise({
                    try: async (): Promise<number> => {
                        try {
                            await workflow.create({
                                id,
                                params: target,
                                retention: {
                                    successRetention: retention.success,
                                    errorRetention: retention.error,
                                },
                            });
                            return 1;
                        } catch (error) {
                            if (alreadyExists(error)) return 0;
                            throw error;
                        }
                    },
                    catch: (cause) => cause,
                }),
            { concurrency: 10 },
        ).pipe(
            Effect.map((created) => ({
                started: created.reduce((sum, n) => sum + n, 0),
            })),
        );
