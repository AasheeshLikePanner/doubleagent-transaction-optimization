import { web } from '@e2e-dev/web';

/** Config for the real e2e runner. No `agents` block: these tests use screen steps only. */
export default {
  targets: [
    {
      engine: web(),
      app: { url: process.env.APP_URL ?? 'http://127.0.0.1:4173' },
    },
  ],
  // Relative to this config file, so the runner writes next to it.
  output: '.e2e',
};
