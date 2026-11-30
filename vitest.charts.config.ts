import { defineConfig } from "vitest/config";
export default defineConfig({
  resolve: { alias: { "@": new URL("./src", import.meta.url).pathname } },
  esbuild: { jsx: "automatic" },
  test: {
    include: [
      "tests/fast-chart.test.ts",
      "tests/etf-instrument-chart.test.ts",
      "tests/etf-instrument-chart-ui.test.tsx",
      "tests/instrument-chart-cache.test.ts",
      "tests/instrument-chart-loading.test.ts",
      "tests/instrument-chart-ui.test.tsx",
      "tests/storage-read-retry.test.ts",
      "tests/storage-read-budget.test.ts",
      "tests/full-instrument-charts.test.ts",
      "tests/chart-preparation.test.ts",
      "tests/chart-preparation-ui.test.tsx",
      "tests/chart-read-regression.test.ts",
      "tests/manual-master-price-exit-storage.test.ts",
    ],
  },
});
