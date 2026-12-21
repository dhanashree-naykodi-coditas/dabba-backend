import { defineConfig } from 'vitest/config';
// The tests build whole worlds (cooks, customers, subscriptions with a month of meal days), so they need more than the default time.
export default defineConfig({ test: { fileParallelism: false, hookTimeout: 60000, testTimeout: 120000 } });
