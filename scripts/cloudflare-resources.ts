const HOSTNAME =
    /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;
const DATABASE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const KV = /^[a-f0-9]{32}$/u;

export const localResources = {
    domain: 'larafeed.example.com',
    database: '00000000-0000-4000-8000-000000000010',
    fullContent: '00000000000000000000000000000010',
    oauth: '00000000000000000000000000000020',
};

const testResources = {
    ...localResources,
    database: '05458985-c8cf-4925-adea-7508e05196b3',
    fullContent: '00000000000000000000000000000011',
    oauth: '00000000000000000000000000000021',
};

// Vite's normal build mode is "production", never the maintainer's "prod".
export function resources(
    mode: string | undefined,
    env: NodeJS.ProcessEnv,
    remote = false,
) {
    if (mode === 'test') return testResources;
    if (mode === 'development') return localResources;
    const prefix = mode === 'prod' ? 'LARAFEED_PRODUCTION_' : 'LARAFEED_';
    if (mode !== 'prod' && !remote && !env.LARAFEED_DOMAIN)
        return localResources;
    function required(key: string, pattern: RegExp) {
        const value = env[prefix + key];
        if (!value || !pattern.test(value))
            throw new Error(`Set a valid ${prefix}${key}`);
        return value;
    }
    const result = {
        domain: required('DOMAIN', HOSTNAME),
        database: required('D1_ID', DATABASE),
        fullContent: required('FULL_CONTENT_KV_ID', KV),
        oauth: required('OAUTH_KV_ID', KV),
    };
    if (result.oauth === result.fullContent)
        throw new Error('Use separate KV namespaces');
    return result;
}
