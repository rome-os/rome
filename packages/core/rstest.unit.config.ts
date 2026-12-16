import { defineConfig } from "@rstest/core";
import config from "./rstest.config.js";

export default defineConfig(
  process.env.CI
    ? config
    : {
        ...config,
        isolate: false,
        // Leave CPU headroom during local editing. Override with --pool.maxWorkers.
        pool: { ...config.pool, maxWorkers: 2 },
        setupFiles: ["./src/test/reset-unit-worker-state.ts"].concat(config.setupFiles ?? []),
        plugins: [
          ...(config.plugins ?? []),
          {
            name: "rome:unit-file-runtime",
            setup(api) {
              api.onBeforeCreateCompiler(({ bundlerConfigs }) => {
                for (const bundlerConfig of bundlerConfigs) {
                  // Each test entry owns its module factories and mocks.
                  bundlerConfig.optimization ??= {};
                  bundlerConfig.optimization.runtimeChunk = false;
                }
              });
            },
          },
        ],
      },
);
