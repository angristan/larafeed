import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { localResources } from '../cloudflare.config';

const packageJson = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
) as { readonly scripts: Readonly<Record<string, string>> };

const scripts = packageJson.scripts;

describe('deployment scripts', () => {
    it('migrates the same local database used by Vite', () => {
        expect(scripts['d1:migrate:local']).toBe(
            `cf d1 migrations apply ${localResources.database} --local`,
        );
    });

    it.each([
        [
            'deploy',
            'vite build --mode portable',
            'd1:migrate',
            'cf deploy --prebuilt --no-provision --worker larafeed-template',
        ],
        [
            'deploy:production',
            'bun run build:production',
            'd1:migrate:production',
            'bun run deploy:artifact',
        ],
    ])(
        '%s checks one build before migration and deploys it without rebuilding',
        (scriptName, buildScript, migrationScript, deployScript) => {
            expect(scripts[scriptName]?.split(' && ')).toEqual([
                buildScript,
                'bun run deploy:artifact:check',
                `bun run ${migrationScript}`,
                deployScript,
            ]);
        },
    );

    it('runs the canonical release gate before production deployment', () => {
        expect(scripts['release:production']).toBe(
            'bun run validate:release && bun run deploy:production',
        );
        expect(scripts['validate:release']).toBe(
            'bun run validate && bun run d1:validate:large',
        );
    });
});
