// vault-web: 案内の「Obsidian のセットアップ」と、設定の「Obsidian との連携」を、実際の部品と CSS で動かす。
// 本体（desktop/src-tauri/src/obsidian_sync.rs）は、CLI と同じ順番で状態が変わる代役にする（init は取り込みの前に設定を書く）。
// 先に npm run build を済ませておく（CSS は client_bundle のものを使う）。
import { fileURLToPath } from "node:url";
import { expect, type Page, test as base } from "@playwright/test";
import { build } from "esbuild";

type Native = {
  configured: boolean;
  synced: boolean;
  /** 設定にあるフォルダ */
  folder: string;
  /** 設定のフォルダが無くなっている */
  folderGone: boolean;
  autostart: boolean;
  /** 取り込みの通信が失敗している */
  offline: boolean;
  /** 同期のログインが切れている */
  signedOut: boolean;
  installFails: boolean;
  /** 前の版の本体のように、synced を返さない */
  silent: boolean;
  lastError: string | null;
  preview: Record<string, unknown>;
  state: { new: boolean; vault: boolean; cloud: boolean };
  calls: string[];
};

const test = base.extend<{}, { script: string }>({
  script: [
    async ({ playwright: _playwright }, use) => {
      const result = await build({
        stdin: {
          resolveDir: fileURLToPath(new URL("../../client/components/", import.meta.url)),
          loader: "tsx",
          contents: `
            import { render } from "preact";
            import { ObsidianSetup } from "./vault_web_obsidian_setup_view.tsx";
            import { ObsidianSyncSection } from "./vault_web_obsidian_sync_section.tsx";
            globalThis.mount = (which) => {
              const notices = [];
              const client = {
                bootConfig: { connected: true, spaceFolderPath: "github:me/notes", githubRepo: { owner: "me", repo: "notes", branch: "main" } },
                ui: { flashNotification: (text) => notices.push(text) },
                // client.ts の reportError と同じく、内部向けの文をそのまま通知に出す
                reportError: (e) => notices.push("Error: " + e.message),
                navigate: async (ref) => { globalThis.navigated = ref.path; },
              };
              globalThis.notices = notices;
              const Part = which === "settings" ? ObsidianSyncSection : ObsidianSetup;
              render(<div id="sb-main"><Part client={client} /></div>, document.getElementById("sb-root"));
            };
          `,
        },
        bundle: true,
        write: false,
        format: "iife",
        jsx: "automatic",
        jsxImportSource: "preact",
        logLevel: "silent",
      });
      await use(result.outputFiles[0].text);
    },
    { scope: "worker" },
  ],
});

async function open(page: Page, script: string, { which = "setup", mark = "pending", ...native }: Partial<Native> & { which?: string; mark?: string } = {}) {
  await page.route("http://app.test/**", (route) =>
    route.request().isNavigationRequest()
      ? route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="ja" data-theme="light"><body><div id="sb-root"></div></body></html>' })
      : route.fulfill({ status: 404 }));
  await page.addInitScript(([native, mark]) => {
    localStorage.setItem("vw-language", "ja");
    if (mark) localStorage.setItem("vw-obsidian-setup", mark as string);
    const m = Object.assign({
      folder: "/Users/me/Documents/Rootlore/notes", folderGone: false,
      configured: false, synced: false, autostart: false, offline: false, signedOut: false, installFails: false, silent: false, lastError: null,
      preview: {}, state: { new: true, vault: false, cloud: false }, calls: [],
    }, native) as any;
    (globalThis as any).native = m;
    const answer = (ok: boolean, output = "") => ({ ok, code: ok ? 0 : 1, output, timedOut: false });
    const download = () => {
      if (m.signedOut) return answer(false, "rootlore login");
      if (m.offline) {
        m.lastError = "git/trees: HTTP 500";
        return answer(false, "git/trees: HTTP 500");
      }
      m.synced = true;
      m.lastError = null;
      return answer(true);
    };
    (globalThis as any).__TAURI_INTERNALS__ = {
      invoke: async (command: string, args: any) => {
        if (command === "sync_overview") {
          return {
            supported: true, cli: true, configured: m.configured, folder: m.configured ? m.folder : null,
            folderOk: m.configured && !m.folderGone, repo: m.configured ? "me/notes (main)" : null, obsidian: false, allowPublic: false,
            autostart: m.autostart, daemon: m.autostart ? "running" : "stopped", inObsidian: false,
            status: m.autostart ? { conflicts: [], held: [], lastPullAt: m.synced ? 1798000000 : null, pending: 0, stopReason: null, lastError: m.lastError } : null,
            defaultFolder: "/Users/me/Documents/Rootlore/notes",
            ...(m.silent ? {} : { synced: m.configured ? m.synced : null }),
          };
        }
        if (command === "sync_folder_state") return m.state;
        if (command === "sync_pick_folder") return "/Users/me/Notes";
        if (command === "sync_progress") return null;
        if (command === "sync_open_in_obsidian") return "choose";
        if (command !== "sync_action") return null;
        m.calls.push(args.action);
        await new Promise((r) => setTimeout(r, 30));
        switch (args.action) {
          case "preview":
            return answer(true, JSON.stringify({
              folder: args.folder, repo: "me/notes", branch: "main", same: 0, localOnly: 0, remoteOnly: 3, differ: 0, held: 0, paused: 0, other: 0, differPaths: [], ...m.preview,
            }));
          case "login":
            m.signedOut = false;
            return answer(true);
          case "init":
            m.configured = true;
            m.folder = args.folder;
            m.folderGone = false;
            return download();
          case "pull":
            if (m.folderGone) return answer(false, "同期フォルダが見つかりません");
            return download();
          case "install":
            if (m.installFails) return answer(false, "launchctl: 5");
            m.autostart = true;
            return answer(true);
        }
        return answer(true);
      },
    };
  }, [native, mark] as const);
  await page.goto("http://app.test/v/");
  await page.addStyleTag({ path: "client_bundle/client/.client/main.css" });
  await page.addScriptTag({ content: script });
  await page.evaluate((w) => (globalThis as any).mount(w), which);
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const change = (page: Page, values: Partial<Native>) => page.evaluate((v) => Object.assign((globalThis as any).native, v), values);
const calls = (page: Page): Promise<string[]> => page.evaluate(() => (globalThis as any).native.calls);
const marks = (page: Page) => page.locator(".vw-ob-progress > li").evaluateAll((items) => items.map((i) => (i as HTMLElement).dataset.state));

test("取り込みに失敗したままやり直しても、つながったと言わない。通信が戻ると取り込んでから進む", async ({ page, script }) => {
  await open(page, script, { offline: true });
  await button(page, "同期を始める").click();
  await expect(page.getByText("同期を始められませんでした")).toBeVisible();
  // 失敗の印は、失敗した取り込みに付く
  expect(await marks(page)).toEqual(["done", "failed", "todo"]);
  await button(page, "もう一度試す").click();
  await expect.poll(async () => (await calls(page)).length).toBeGreaterThan(2);
  await expect(page.getByText("同期を始められませんでした")).toBeVisible();
  await expect(page.getByText("Obsidian でフォルダを開く")).toHaveCount(0);
  expect(await marks(page)).toEqual(["done", "failed", "todo"]);
  await change(page, { offline: false });
  await button(page, "もう一度試す").click();
  await expect(page.getByText("Obsidian でフォルダを開く")).toBeVisible();
  expect((await calls(page)).slice(-2)).toEqual(["pull", "install"]);
});

test("自動起動の登録だけが失敗したときは、登録に失敗の印を付け、取り込みをやり直さない", async ({ page, script }) => {
  await open(page, script, { installFails: true });
  await button(page, "同期を始める").click();
  await expect(page.getByText("同期を始められませんでした")).toBeVisible();
  expect(await marks(page)).toEqual(["done", "done", "failed"]);
  await change(page, { installFails: false });
  await button(page, "もう一度試す").click();
  await expect(page.getByText("Obsidian でフォルダを開く")).toBeVisible();
  expect(await calls(page)).toEqual(["preview", "init", "install", "install"]);
});

test("取り込みの途中でアプリを閉じた人には、開き直したときに続きを出す", async ({ page, script }) => {
  await open(page, script, { configured: true, synced: false });
  await expect(page.getByText("取り込みがまだ終わっていません")).toBeVisible();
  expect(await marks(page)).toEqual(["done", "failed", "todo"]);
  await button(page, "取り込みを続ける").click();
  await expect(page.getByText("Obsidian でフォルダを開く")).toBeVisible();
  expect(await calls(page)).toEqual(["pull", "install"]);
});

test("続きの途中でログインが切れていたら、案内の中でログインし直して続けられる", async ({ page, script }) => {
  await open(page, script, { configured: true, synced: false, signedOut: true });
  await button(page, "取り込みを続ける").click();
  await button(page, "ログイン").click();
  await expect(page.getByText("Obsidian でフォルダを開く")).toBeVisible();
  expect(await calls(page)).toEqual(["pull", "login", "pull", "install"]);
});

test("続きの画面を開いている間に裏の同期が取り込みを終えたら、次へ進む", async ({ page, script }) => {
  await open(page, script, { configured: true, synced: false, autostart: true });
  await expect(button(page, "取り込みを続ける")).toBeVisible();
  await change(page, { synced: true });
  await expect(page.getByText("Obsidian でフォルダを開く")).toBeVisible({ timeout: 15_000 });
  expect(await calls(page)).toEqual([]);
});

test("取り込みの途中でフォルダが無くなっていたら、選び直したフォルダで最初から始める", async ({ page, script }) => {
  await open(page, script, { configured: true, synced: false, folderGone: true });
  await button(page, "変更…").click();
  await expect(page.locator(".vw-ob-path .vw-sync-path")).toHaveText("/Users/me/Notes");
  await button(page, "同期を始める").click();
  await expect(page.getByText("Obsidian でフォルダを開く")).toBeVisible();
  expect(await calls(page)).toEqual(["preview", "init", "install"]);
});

test("前に同期していた記録が残っていても、失敗した取り込みを済んだとみなさない", async ({ page, script }) => {
  await open(page, script, { synced: true, offline: true });
  await button(page, "同期を始める").click();
  await button(page, "もう一度試す").click();
  await expect.poll(async () => (await calls(page)).length).toBeGreaterThan(2);
  await expect(page.getByText("同期を始められませんでした")).toBeVisible();
  await change(page, { offline: false });
  await button(page, "もう一度試す").click();
  await expect(page.getByText("Obsidian でフォルダを開く")).toBeVisible();
  expect(await calls(page)).toEqual(["preview", "init", "pull", "pull", "install"]);
});

test("設定でも、取り込みが済むまでは済んだと見せず、続けられる", async ({ page, script }) => {
  await open(page, script, { which: "settings", configured: true, synced: false, autostart: true, lastError: "git/trees: HTTP 500" });
  await expect(page.getByText("最初の取り込みがまだ終わっていません")).toBeVisible();
  await expect(page.getByText("動作中")).toHaveCount(0);
  await button(page, "取り込みを続ける").click();
  await expect(page.getByText("動作中")).toBeVisible();
  await expect(page.getByText("最初の取り込みがまだ終わっていません")).toHaveCount(0);
});

for (const silent of [false, true]) {
  test(`すでに同期している人には、続きも「終わっていません」も出さない（取り込みの記録${silent ? "を読めない" : "がある"}）`, async ({ page, script }) => {
    await open(page, script, { which: "settings", configured: true, synced: !silent, silent, autostart: true, lastError: "Rootlore に届きませんでした" });
    await expect(page.getByText("動作中")).toBeVisible();
    await expect(page.getByText("終わっていません")).toHaveCount(0);
    await page.evaluate(() => (globalThis as any).mount("setup"));
    await expect.poll(() => page.evaluate(() => localStorage.getItem("vw-obsidian-setup"))).toBe("done");
    await expect(page.locator(".vw-ob")).toHaveCount(0);
  });
}

test("失敗しても、内部向けの英語の通知は出さない", async ({ page, script }) => {
  await open(page, script, { offline: true });
  await button(page, "同期を始める").click();
  await expect(page.getByText("完了できませんでした")).toBeVisible();
  expect(await page.evaluate(() => (globalThis as any).notices)).toEqual([]);
});

test("違うブランチを選んだときも止まり、両方の名前を出す", async ({ page, script }) => {
  await open(page, script, { preview: { branch: "draft" } });
  await button(page, "同期を始める").click();
  await expect(button(page, "リポジトリを選び直す")).toBeVisible();
  await expect(page.locator(".vw-ob-body")).toContainText("main");
  await expect(page.locator(".vw-ob-body")).toContainText("draft");
  expect(await calls(page)).toEqual(["preview"]);
});

for (const [width, height] of [[1200, 800], [1008, 660], [390, 844]] as const) {
  test(`確認の画面のボタンは、行がすべて出ても隠れない（${width}x${height}）`, async ({ page, script }) => {
    await page.setViewportSize({ width, height });
    await open(page, script, {
      state: { new: false, vault: false, cloud: true },
      preview: { same: 12, localOnly: 128, differ: 2, held: 4, paused: 25, other: 6, differPaths: ["a.md", "b.md"] },
    });
    await button(page, "同期を始める").click();
    for (const name of ["フォルダを変更…", "このまま始める"]) await expect(button(page, name)).toBeInViewport({ ratio: 1 });
    // 下まで送ると、確認の欄がボタンに隠れずに押せる
    await page.getByRole("checkbox").check();
    await expect(button(page, "このまま始める")).toBeEnabled();
  });
}
