import { describe, expect, it } from 'vitest';
import { workerConfig } from '../cloudflare.config';

const env = {
    LARAFEED_PRODUCTION_DOMAIN: 'feeds.example.com',
    LARAFEED_PRODUCTION_D1_ID: '00000000-0000-4000-8000-000000000001',
    LARAFEED_PRODUCTION_FULL_CONTENT_KV_ID: '1'.repeat(32),
    LARAFEED_PRODUCTION_OAUTH_KV_ID: '2'.repeat(32),
};
describe('Cloudflare Worker modes', () => {
    it('never promotes a default Vite build to prod', () => {
        const worker = workerConfig('production', env);
        expect(worker.name).toBe('larafeed-template');
        expect(worker.domains).toEqual([]);
        expect(worker.workersDev).toBe(true);
        expect(worker.env.AUTH_DEV_LOGIN_ENABLED?.value).toBe('false');
        expect(worker.env.DB.id).not.toBe(env.LARAFEED_PRODUCTION_D1_ID);
        expect(worker.env.AI).toBeUndefined();
        expect(() => workerConfig('portable', env)).toThrow(/LARAFEED_DOMAIN/u);
    });
    it('uses only portable resources for a self-hosted build', () => {
        const portable = Object.fromEntries(
            Object.entries(env).map(([k, v]) => [
                k.replace('PRODUCTION_', ''),
                v,
            ]),
        );
        const worker = workerConfig('portable', portable);
        expect(worker.env.DB.id).toBe(portable.LARAFEED_D1_ID);
        expect(worker.env.AUTH_ORIGIN.value).toBe('https://feeds.example.com');
        expect(worker.env.OAUTH_KV.id).toBe(portable.LARAFEED_OAUTH_KV_ID);
        expect(worker.env.FULL_CONTENT_KV.id).toBe(
            portable.LARAFEED_FULL_CONTENT_KV_ID,
        );
        expect(() => workerConfig('prod', portable)).toThrow(
            /LARAFEED_PRODUCTION_DOMAIN/u,
        );
    });
    it('keeps test resources isolated', () => {
        const test = workerConfig('test', env);
        expect(test.env.AUTH_ENVIRONMENT.value).toBe('test');
        expect(test.env.DB.id).not.toBe(
            workerConfig('production', env).env.DB.id,
        );
        expect(test.triggers).toEqual([]);
    });
    it('configures the production route, origin, schedule and rate limits', () => {
        const worker = workerConfig('prod', env);
        expect(worker).toMatchObject({
            name: 'larafeed',
            workersDev: false,
            previewUrls: false,
            domains: [],
            placement: { mode: 'smart' },
            triggers: [
                { type: 'fetch', pattern: 'feeds.example.com/*' },
                { type: 'scheduled', schedule: '*/5 * * * *' },
            ],
            observability: { issues: { enabled: true } },
        });
        expect(worker.env).toMatchObject({
            AUTH_ORIGIN: { value: 'https://feeds.example.com' },
            AUTH_OPERATOR_SECRET: { type: 'secret' },
            DB: { id: env.LARAFEED_PRODUCTION_D1_ID },
            AUTH_RATE_LIMITER: { namespace: '1001', simple: { limit: 20 } },
            COMPAT_RATE_LIMITER: { namespace: '2001', simple: { limit: 300 } },
            IMAGE_RATE_LIMITER: { namespace: '3001', simple: { limit: 600 } },
        });
        expect(worker.env.AUTH_DEV_LOGIN_ENABLED).toBeUndefined();
    });
    it('requires valid, distinct production resources', () => {
        for (const key of Object.keys(env))
            expect(() =>
                workerConfig('prod', { ...env, [key]: undefined }),
            ).toThrow(key);
        for (const domain of [
            'localhost',
            'Feeds.example.com',
            'https://feeds.example.com',
            'feeds.example.com/',
        ])
            expect(() =>
                workerConfig('prod', {
                    ...env,
                    LARAFEED_PRODUCTION_DOMAIN: domain,
                }),
            ).toThrow(/DOMAIN/u);
        expect(() =>
            workerConfig('prod', {
                ...env,
                LARAFEED_PRODUCTION_OAUTH_KV_ID:
                    env.LARAFEED_PRODUCTION_FULL_CONTENT_KV_ID,
            }),
        ).toThrow(/separate/u);
    });
});
