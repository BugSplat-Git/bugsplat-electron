import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
    resolve: {
        alias: {
            electron: fileURLToPath(new URL('./__mocks__/electron.ts', import.meta.url)),
            'virtual:main-watchdog-worker': fileURLToPath(
                new URL('./spec/helpers/watchdog-worker-stub.ts', import.meta.url),
            ),
        },
    },
    define: {
        __SDK_VERSION__: JSON.stringify('0.0.0-test'),
        __RRWEB_VERSION__: JSON.stringify('0.0.0-rrweb-test'),
    },
    test: {
        include: ['spec/**/*.spec.ts'],
        exclude: ['spec/build/**'],
        environment: 'node',
        setupFiles: ['spec/setup.ts'],
        clearMocks: true,
        restoreMocks: true,
    },
});
