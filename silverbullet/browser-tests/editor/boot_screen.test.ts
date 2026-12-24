// 起動が進まないときの案内（scripts/boot_screen.mjs と client/vault_web_boot.ts）。
// ビルドした画面（リポジトリの dist/）をそのまま開くので、先に根で npm run build をしておく
import { access, stat } from "node:fs/promises";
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
};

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
      return route.fulfill({ path: path.join(dist, "index.html") });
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
