import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { bindings, defineConfig, triggers } from 'cf/config';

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
function resources(mode: string | undefined, env: NodeJS.ProcessEnv) {
    if (mode === 'test') return testResources;
    if (mode === 'development') return localResources;
    const prefix = mode === 'prod' ? 'LARAFEED_PRODUCTION_' : 'LARAFEED_';
    if (mode !== 'prod' && mode !== 'portable' && !env.LARAFEED_DOMAIN)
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

// Local overrides and tests may supply other string values.
const text = (value: string) => bindings.text(value);

export function workerConfig(mode: string | undefined, env: NodeJS.ProcessEnv) {
    const prod = mode === 'prod';
    const test = mode === 'test';
    const name = prod
        ? 'larafeed'
        : test
          ? 'larafeed-test'
          : 'larafeed-template';
    const ids = resources(mode, env);
    const workflow = (suffix: string, exportName: string) =>
        bindings.workflow({
            name: `${name}-${suffix}`,
            worker: name,
            exportName,
        });
    const limit = (
        portable: string,
        production: string,
        testing: string,
        normal: number,
    ) =>
        bindings.rateLimit({
            namespace: test ? testing : prod ? production : portable,
            simple: { limit: test ? 1000 : normal, period: 60 },
        });
    const worker = {
        name,
        compatibilityDate: '2026-07-18',
        compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
        entrypoint: './src/worker/index.ts',
        workersDev: !prod,
        previewUrls: !prod,
        domains: prod ? [ids.domain] : [],
        placement: { mode: 'smart' as const },
        observability: {
            enabled: true,
            logs: {
                enabled: true,
                headSamplingRate: 1,
                invocationLogs: true,
                persist: true,
            },
            traces: { enabled: true, headSamplingRate: 1, persist: true },
            ...(prod && { issues: { enabled: true } }),
        },
        assets: {
            notFoundHandling: 'single-page-application' as const,
            runWorkerFirst: [
                '/api/*',
                '/export',
                '/up',
                '/mcp',
                '/authorize',
                '/oauth/*',
                '/.well-known/oauth-*',
            ],
        },
        triggers: test
            ? []
            : [
                  ...(prod
                      ? [triggers.fetch({ pattern: `${ids.domain}/*` })]
                      : []),
                  triggers.scheduled({
                      schedule: prod ? '*/5 * * * *' : '*/10 * * * *',
                  }),
              ],
        env: {
            AUTH_ENVIRONMENT: text(test ? 'test' : 'production'),
            AUTH_ORIGIN: text(`https://${ids.domain}`),
            AUTH_RP_NAME: text(test ? 'Larafeed Test' : 'Larafeed'),
            AUTH_CHALLENGE_TTL_SECONDS: text('300'),
            AUTH_SESSION_TTL_SECONDS: text('2592000'),
            TURNSTILE_ENABLED: text('false'),
            ...(!prod && !test && { AUTH_DEV_LOGIN_ENABLED: text('false') }),
            AI_SUMMARY_ENABLED: text(String(prod)),
            AI_GATEWAY_NAME: text(test ? 'larafeed-test' : 'larafeed'),
            AI_MODEL: text('@cf/mistralai/mistral-small-3.1-24b-instruct'),
            FULL_CONTENT_ENABLED: text('true'),
            REFRESH_SCHEDULER_ENABLED: text('true'),
            REFRESH_DUE_LIMIT: text(prod ? '10' : '5'),
            OPML_IMPORT_ENABLED: text('true'),
            FAVICON_REFRESH_ENABLED: text(String(prod || test)),
            IMAGES_ENABLED: text(String(prod || test)),
            AUTH_OPERATOR_SECRET: bindings.secret(),
            DB: bindings.d1({ name, id: ids.database }),
            FULL_CONTENT_KV: bindings.kv({ id: ids.fullContent }),
            OAUTH_KV: bindings.kv({ id: ids.oauth }),
            OPML_IMPORT_WORKFLOW: workflow('opml-import', 'OpmlImportWorkflow'),
            FEED_REFRESH_WORKFLOW: workflow(
                'feed-refresh',
                'FeedRefreshWorkflow',
            ),
            FAVICON_REFRESH_WORKFLOW: workflow(
                'favicon-refresh',
                'FaviconRefreshWorkflow',
            ),
            ...(prod && { AI: bindings.ai({}) }),
            IMAGES: bindings.images({}),
            AUTH_RATE_LIMITER: limit('9001', '1001', '1002', 20),
            COMPAT_RATE_LIMITER: limit('9002', '2001', '2002', 300),
            IMAGE_RATE_LIMITER: limit('9003', '3001', '3002', 600),
        },
    };
    // Miniflare 5 reads .dev.vars for secrets only. Override declared text
    // bindings only in vite dev, never in test or deploy artifacts.
    if (mode === 'development' && existsSync('.dev.vars')) {
        const overrides = parseEnv(readFileSync('.dev.vars', 'utf8'));
        for (const [key, binding] of Object.entries(worker.env)) {
            const value = overrides[key];
            if (binding.type === 'text' && value !== undefined)
                binding.value = value;
        }
    }
    return worker;
}
export default defineConfig(({ mode }) => ({
    worker: workerConfig(mode, process.env),
}));
