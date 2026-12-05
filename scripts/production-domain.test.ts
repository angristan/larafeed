import { describe, expect, it } from 'vitest';

import { productionDomainConfig } from './production-domain';

describe('productionDomainConfig', () => {
    it('routes the production Worker to the configured domain', () => {
        expect(
            productionDomainConfig('production', 'feeds.example.com'),
        ).toEqual({
            routes: [{ pattern: 'feeds.example.com', custom_domain: true }],
            vars: { AUTH_ORIGIN: 'https://feeds.example.com' },
        });
    });

    it('refuses to build production without a valid domain', () => {
        for (const domain of [
            undefined,
            '',
            'https://feeds.example.com',
            'feeds.example.com/',
            'Feeds.Example.com',
            'localhost',
        ]) {
            expect(() => productionDomainConfig('production', domain)).toThrow(
                /LARAFEED_PRODUCTION_DOMAIN/u,
            );
        }
    });

    it('leaves other environments to wrangler.jsonc', () => {
        expect(productionDomainConfig(undefined, undefined)).toBeUndefined();
        expect(
            productionDomainConfig('vitest', 'feeds.example.com'),
        ).toBeUndefined();
    });
});
