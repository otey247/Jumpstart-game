import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["packages/*/test/**/*.test.ts", "apps/server/test/unit/**/*.test.ts", "apps/web/test/**/*.test.ts"],
          exclude: [...configDefaults.exclude, "apps/web/test/integration/**"],
          environment: "node",
        },
      },
      {
        test: {
          name: "integration",
          include: ["apps/server/test/integration/**/*.test.ts"],
          environment: "node",
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 30_000,
          env: {
            DATABASE_URL: process.env.DATABASE_URL ?? "postgres://gt:gt@localhost:5432/gt_test",
          },
        },
      },
      {
        // The web client against the real server in this process: RemoteStores in Node over ws, with
        // fake-indexeddb behind y-indexeddb. Its own database, so it never shares one with the project above.
        test: {
          name: "web-integration",
          include: ["apps/web/test/integration/**/*.test.ts"],
          environment: "node",
          fileParallelism: false,
          testTimeout: 60_000,
          hookTimeout: 60_000,
          env: {
            DATABASE_URL: process.env.WEB_DATABASE_URL ?? "postgres://gt:gt@localhost:5432/gt_web_test",
          },
        },
      },
    ],
  },
});
