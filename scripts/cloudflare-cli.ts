import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { localResources, resources } from './cloudflare-resources.ts';

// cf requires Node, even when the parent package script runs under Bun.
function cf(...args: string[]) {
    execFileSync(process.execPath, ['node_modules/cf/bin/cf', ...args], {
        stdio: 'inherit',
    });
}

const [command, target] = process.argv.slice(2);
if (command === 'local') {
    cf('d1', 'migrations', 'apply', localResources.database, '--local');
} else if (command === 'deploy') {
    const dir = '.cloudflare/output/v1';
    const {
        buildContext: { mode },
    } = JSON.parse(readFileSync(`${dir}/config.json`, 'utf8'));
    if (mode !== 'prod' && mode !== 'production')
        throw new Error('Unexpected build mode');
    const ids = resources(mode, process.env, true);
    const worker = JSON.parse(
        readFileSync(`${dir}/workers/default/worker.config.json`, 'utf8'),
    );
    if (
        worker.name !== (mode === 'prod' ? 'larafeed' : 'larafeed-template') ||
        worker.env.DB.id !== ids.database ||
        worker.env.FULL_CONTENT_KV.id !== ids.fullContent ||
        worker.env.OAUTH_KV.id !== ids.oauth ||
        worker.env.AUTH_ORIGIN.value !== `https://${ids.domain}`
    ) {
        throw new Error('Stale deployment artifact. Rebuild before deploying.');
    }
    const secrets = '.dev.vars.deploy';
    cf(
        'deploy',
        '--prebuilt',
        '--no-provision',
        ...(mode !== 'prod' && existsSync(secrets)
            ? ['--secrets-file', secrets]
            : []),
    );
} else if (
    (command === 'apply' || command === 'list') &&
    (target === 'prod' || target === 'portable')
) {
    const ids = resources(target, process.env, true);
    cf('d1', 'migrations', command, ids.database, '--mode', target);
} else {
    throw new Error('Invalid Cloudflare command');
}
