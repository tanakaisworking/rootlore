// Worker のテスト（npm test）は Node で動かす。Cloudflare の実行環境だけにあるモジュールは、テスト用の代わりに差し替える
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // workers-oauth-provider が読み込む（worker/main.ts）
      "cloudflare:workers": fileURLToPath(new URL("./worker/test_cloudflare_workers.ts", import.meta.url)),
    },
  },
  // node_modules の中の import にも上の差し替えを効かせる
  test: { server: { deps: { inline: ["@cloudflare/workers-oauth-provider"] } } },
});
