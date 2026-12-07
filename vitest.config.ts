import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Tests never load the real .env, never hold keys, never use the real KILL
    // file and never touch the real database.
    env: {
      ELYSCOPE_ENV_FILE: '/nonexistent/elyscope-test.env',
      ELYSCOPE_KEY_ROLES: '',
      DRY_RUN: 'true',
      POST_DRY_RUN: 'true',
      X_ENABLED: 'false',
      // The builder tests exercise the X bio path; production default is off (see the toggle test).
      X_BIO_LOOKUP: 'true',
      DB_PATH: ':memory:',
      KILL_FILE: '/tmp/elyscope-test-KILL',
      AGENT_ADDRESS: '0x1111111111111111111111111111111111111111',
      BUYBACK_ADDRESS: '0x2222222222222222222222222222222222222222',
      DEPLOYER_ADDRESS: '0x3333333333333333333333333333333333333333',
      COSTS_ADDRESS: '0x4444444444444444444444444444444444444444',
    },
    fileParallelism: false,
  },
});
