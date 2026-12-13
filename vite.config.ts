import { fileURLToPath, URL } from 'node:url';
import { cloudflare } from '@cloudflare/vite-plugin';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

import { mcpAppView } from './scripts/mcp-app-view-plugin.ts';

export default defineConfig(({ command }) => ({
    plugins: [
        react(),
        cloudflare({ viteEnvironment: { name: 'worker' } }),
        mcpAppView(),
    ],
    environments: {
        // Keep the Worker minified in both modes.
        worker: { build: { minify: true } },
    },
    envDir: command === 'serve' ? '.' : false,
    resolve: {
        alias: {
            '@': fileURLToPath(new URL('./src/client', import.meta.url)),
            '@shared': fileURLToPath(new URL('./src/shared', import.meta.url)),
            '@tabler/icons-react':
                '@tabler/icons-react/dist/esm/icons/index.mjs',
        },
    },
}));
