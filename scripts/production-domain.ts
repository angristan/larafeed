const HOSTNAME =
    /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;

/**
 * The production Worker's custom domain and `AUTH_ORIGIN`, read from
 * `LARAFEED_PRODUCTION_DOMAIN` at build time so the repository does not name
 * the maintainer's domain. Other environments get nothing.
 */
export const productionDomainConfig = (
    cloudflareEnv: string | undefined,
    domain: string | undefined,
) => {
    if (cloudflareEnv !== 'production') return undefined;
    if (domain === undefined || !HOSTNAME.test(domain)) {
        throw new Error(
            'Set LARAFEED_PRODUCTION_DOMAIN to the production hostname, such as feeds.example.com, to build the production Worker.',
        );
    }
    return {
        routes: [{ pattern: domain, custom_domain: true }],
        vars: { AUTH_ORIGIN: `https://${domain}` },
    };
};
