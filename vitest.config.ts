import { join } from "node:path";
import { defineConfig } from "vitest/config";

const src = (path: string): string => join(import.meta.dirname, "src", path);
export default defineConfig({
  test: { include: ["tests/**/*.test.ts"] },
  // Пример магазина пишет имя пакета, как напишет его потребитель; в тестах это исходники, а не прошлая сборка в dist.
  resolve: {
    alias: [
      { find: /^@kuzin4u\/agentic-core\/merchant$/, replacement: src("merchant/index.ts") },
      { find: /^@kuzin4u\/agentic-core$/, replacement: src("index.ts") },
    ],
  },
});
