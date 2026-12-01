import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Pin the process timezone so tests prove the engine never depends on the host TZ.
    env: { TZ: 'Pacific/Kiritimati' },
  },
});
