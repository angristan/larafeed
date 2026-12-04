import { Context, Effect, Layer } from 'effect';

import { FullContent, fullContentOptions } from '../fullcontent/service';
import { Reader } from '../reader/service';
import { SubscriptionRepository } from '../subscriptions/repository';
import { subscriptionOptions } from '../subscriptions/routes';
import { Subscriptions } from '../subscriptions/service';
import { McpRepository } from './repository';

const makeTools = (env: Env) =>
    Effect.gen(function* () {
        return {
            // Proxied image URLs are relative to Larafeed and need a
            // session, so MCP clients get the publisher's URLs.
            reader: yield* Reader.make({ proxyImages: false }),
            subscriptions: yield* Subscriptions.make(subscriptionOptions(env)),
            // A broken full-content configuration only disables that
            // option; every other tool keeps working.
            fullContent: yield* fullContentOptions(env, {
                proxyImages: false,
            }).pipe(
                Effect.flatMap(FullContent.make),
                Effect.orElseSucceed(() => null),
            ),
            contentPrefixes: (yield* McpRepository).contentPrefixes,
            /** Larafeed's public origin, for absolute favicon URLs in the app. */
            publicOrigin: env.AUTH_ORIGIN,
        };
    });

/** The services the MCP tools call, built once per env. */
export class McpTools extends Context.Service<McpTools>()('larafeed/McpTools', {
    make: makeTools,
}) {
    /** It still needs the Database and McpRepository. */
    static readonly layer = (env: Env) =>
        Layer.effect(McpTools, makeTools(env)).pipe(
            Layer.provide(SubscriptionRepository.layer),
        );
}

export type McpToolServices = McpTools['Service'];
