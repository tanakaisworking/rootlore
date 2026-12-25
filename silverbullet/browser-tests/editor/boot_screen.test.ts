// 起動が進まないときの案内（scripts/boot_screen.mjs と client/vault_web_boot.ts）。
// ビルドした画面（リポジトリの dist/）をそのまま開くので、先に根で npm run build をしておく
import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";

const dist = path.resolve("../dist");
const origin = "https://rootlore.test";
const config = {
  connected: false,
  spaceFolderPath: "github:unknown/none",
  spaceName: "Rootlore",
  indexPage: "ホーム",
  readOnly: true,
  disableServiceWorker: true,
  githubRepo: null,
  disableSpaceStyle: true,
  disablePlugs: true,
};

type Server = {
  /** 何回目の .config にどう答えるか */
  config: (count: number) => "ok" | "error" | "broken";
  client?: "missing" | Promise<void>;
  css?: "missing" | "broken" | "slow";
  /** </body> の前に足すもの（Cloudflare や拡張機能が足すスクリプトの代わり） */
  extra?: string;
};

/** 本番と同じ CSP（scripts/build.mjs が _headers に書く） */
const csp = readFile(path.join(dist, "_headers"), "utf8").then((text) => text.match(/Content-Security-Policy: (.*)/)![1]);

async function open(page: Page, server: Server) {
  const seen = { config: 0, documents: 0, dialogs: 0 };
  page.on("dialog", (dialog) => {
    seen.dialogs++;
    void dialog.dismiss();
  });
  await page.route(origin + "/**", async (route) => {
    const request = route.request();
    const name = decodeURIComponent(new URL(request.url()).pathname).replace(/^\/v\//, "");
    if (request.isNavigationRequest()) {
      seen.documents++;
      const html = await readFile(path.join(dist, "index.html"), "utf8");
      return route.fulfill({
        contentType: "text/html",
        headers: { "Content-Security-Policy": await csp },
        body: html.replace("</body>", (server.extra ?? "") + "</body>"),
      });
    }
    if (name === ".config") {
      const answer = server.config(++seen.config);
      if (answer === "error") return route.fulfill({ status: 503 });
      return answer === "broken" ? route.fulfill({ body: "" }) : route.fulfill({ json: config });
    }
    if (name === ".client/client.js" && server.client) {
      if (server.client === "missing") return route.fulfill({ status: 404 });
      await server.client;
    }
    if (name === ".client/main.css" && server.css) {
      if (server.css === "missing") return route.fulfill({ status: 404 });
      if (server.css === "broken") return route.abort("connectionreset");
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    const file = path.join(dist, name.replace(/^\.fs\/Library\/Std\//, "_base_fs/Library/Std/"));
    try {
      await access(file);
      if (!(await stat(file)).isFile()) throw new Error("not a file");
    } catch {
      return route.fulfill({ status: 404 });
    }
    return route.fulfill({ path: file });
  });
  await page.goto(origin + "/v/");
  return seen;
}

/** 画面が送ったエラーの報告 */
function watchReports(page: Page): string[] {
  const reports: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/errors")) reports.push(request.postData() ?? "");
  });
  return reports;
}

const boot = (page: Page) => page.locator(".vw-boot:not(.vw-boot-inline)");
const reload = (page: Page) => boot(page).getByRole("button", { name: "Reload" });

test("a config that keeps failing ends in a message, and Reload opens the app", async ({ page }) => {
  let working = false;
  const reports = watchReports(page);
  const seen = await open(page, { config: () => working ? "ok" : "error" });
  await expect(reload(page)).toBeVisible({ timeout: 15_000 });
  await expect(boot(page)).toContainText("Couldn't load Rootlore. Please try again.");
  await expect(boot(page).locator(".vw-boot-spinner")).toHaveCount(0);
  // やり直しは決まった回数で終わり、ページを自動では読み込み直さない
  await page.waitForTimeout(5000);
  expect(seen).toEqual({ config: 3, documents: 1, dialogs: 0 });
  expect(reports.filter((body) => body.includes("BootConfigUnanswered"))).toHaveLength(1);
  working = true;
  await reload(page).click();
  await expect(page.locator("#sb-main .cm-editor")).toBeVisible({ timeout: 15_000 });
  await expect(boot(page)).toHaveCount(0);
  expect(seen.documents).toBe(2);
});

for (const failure of ["error", "broken"] as const) {
  test(`one bad answer (${failure}) recovers without a message or a page reload`, async ({ page }) => {
    const seen = await open(page, { config: (count) => count === 1 ? failure : "ok" });
    await expect(boot(page)).toHaveCount(0, { timeout: 15_000 });
    await expect(page.locator("#sb-main .cm-editor")).toBeVisible();
    expect(seen).toEqual({ config: 2, documents: 1, dialogs: 0 });
  });
}

test("a missing script shows the message at once", async ({ page }) => {
  await open(page, { config: () => "ok", client: "missing" });
  await expect(reload(page)).toBeVisible();
});

for (const css of ["missing", "broken"] as const) {
  test(`a stylesheet that doesn't arrive (${css}) shows the message`, async ({ page }) => {
    const reports = watchReports(page);
    let answer = () => {};
    const opening = open(page, { config: () => "ok", css, client: new Promise((resolve) => (answer = resolve)) });
    await expect(reload(page)).toBeVisible();
    answer();
    await opening;
    await expect(boot(page)).toHaveCount(0, { timeout: 15_000 });
    // 30秒の遅れとは記録しない
    expect(reports.filter((body) => body.includes("SlowBoot"))).toHaveLength(0);
  });
}

test("a stylesheet that arrives late says nothing", async ({ page }) => {
  const texts = await watchBootText(page);
  await open(page, { config: () => "ok", css: "slow" });
  await expect(boot(page)).toHaveCount(0, { timeout: 15_000 });
  expect(await texts()).toEqual(["Loading…"]);
});

/** 起動中の画面に出た文を、出た順にすべて記録する */
async function watchBootText(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const seen: string[] = ((globalThis as any).bootTexts = []);
    new MutationObserver(() => {
      const text = document.querySelector(".vw-boot:not(.vw-boot-inline) .vw-boot-text")?.textContent;
      if (text && seen.at(-1) !== text) seen.push(text);
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  return () => page.evaluate(() => (globalThis as any).bootTexts);
}

const foreignScripts = {
  // Cloudflare が rootlore.app のページに自動で足すもの。CSP が止める
  "Cloudflare's beacon": '<script defer src="https://static.cloudflareinsights.com/beacon.min.js/v1"></script>',
  "a browser extension's script": '<script src="chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/inject.js"></script>',
  "a missing script outside the app's files": '<script src="/cdn-cgi/missing.js"></script>',
};
for (const [name, extra] of Object.entries(foreignScripts)) {
  for (const slowdown of [1, 6]) {
    test(`${name} failing says nothing while the app starts (CPU ${slowdown}x slower)`, async ({ page }) => {
      const session = await page.context().newCDPSession(page);
      await session.send("Emulation.setCPUThrottlingRate", { rate: slowdown });
      const texts = await watchBootText(page);
      // 足したスクリプトの失敗が、画面に届いていること
      await page.addInitScript(() => {
        addEventListener("error", (e) => {
          if (e.target instanceof HTMLScriptElement) (globalThis as any).scriptFailed = e.target.src;
        }, true);
      });
      await open(page, { config: () => "ok", extra });
      await expect(boot(page)).toHaveCount(0, { timeout: 25_000 });
      expect(await page.evaluate(() => (globalThis as any).scriptFailed)).toBeTruthy();
      expect(await texts()).toEqual(["Loading…"]);
    });
  }
}

test("the message names the connection when there is none", async ({ page, context }) => {
  await open(page, { config: () => "error" });
  await context.setOffline(true);
  await expect(reload(page)).toBeVisible({ timeout: 15_000 });
  await expect(boot(page)).toContainText("Couldn't load Rootlore. Connect to the internet, then reload.");
});

test("a slow start offers Reload after 30 seconds and still opens when the answer comes", async ({ page }) => {
  await page.clock.install();
  const reports = watchReports(page);
  let answer = () => {};
  // client.js は defer と同じ扱いなので、届くまで goto の load が終わらない
  const opening = open(page, { config: () => "ok", client: new Promise((resolve) => (answer = resolve)) });
  await expect(boot(page)).toContainText("Loading…");
  await page.clock.fastForward(29_000);
  await expect(reload(page)).toHaveCount(0);
  await page.clock.fastForward(2_000);
  await expect(reload(page)).toBeVisible();
  await expect(boot(page)).toContainText("This is taking longer than usual.");
  await page.clock.resume();
  answer();
  await opening;
  await expect(boot(page)).toHaveCount(0, { timeout: 15_000 });
  // 遅れて届いた画面が、起動が遅かったことを記録する
  await expect.poll(() => reports.filter((body) => body.includes("SlowBoot.script")).length).toBe(1);
});

test.describe("in Japanese", () => {
  test.use({ locale: "ja-JP" });
  test("the message is in Japanese", async ({ page }) => {
    await open(page, { config: () => "ok", client: "missing" });
    await expect(boot(page)).toContainText("読み込めませんでした。もう一度お試しください。");
    await expect(boot(page).getByRole("button", { name: "再読み込み" })).toBeVisible();
  });
});
