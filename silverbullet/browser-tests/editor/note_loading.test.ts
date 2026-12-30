// ノートの URL を直接開いたとき、GitHub で確かめ終わるまで「見つかりません」と言わないこと。
// ビルドした画面（リポジトリの dist/）をそのまま開くので、先に根で npm run build をしておく
import { type BrowserContext, expect, type Locator, type Page, test as base } from "@playwright/test";
import { type NoteServer, startNoteServer } from "../note_server.ts";

const test = base.extend<{ server: NoteServer }>({
  server: async ({ playwright: _playwright }, use) => {
    const server = await startNoteServer({ "a.md": "# Note A", "folder/x.md": "# Note X" });
    await use(server);
    server.close();
  },
});
test.use({ serviceWorkers: "allow" });
test.setTimeout(60_000);

const editor = (page: Page) => page.locator("#sb-editor .cm-content");
const loading = (page: Page) => page.locator(".vw-boot-inline");
const syncing = (page: Page) => page.getByText("Syncing with GitHub…");
const bootFailed = (page: Page) => page.getByText("Couldn't load Rootlore.");
const missing = (page: Page) => page.getByRole("heading", { name: "This note doesn't exist" });
const unconfirmed = (page: Page) => page.getByRole("heading", { name: "Couldn't load this note" });

/** 前に使ったことのあるブラウザにする（端末にノートの写しと一覧があり、Service Worker は止まっている） */
async function visitedBefore(context: BrowserContext, server: NoteServer) {
  const page = await context.newPage();
  await page.goto(server.url + "a");
  await expect(editor(page)).toContainText("Note A", { timeout: 20_000 });
  await expect.poll(() => page.evaluate(() => localStorage.getItem("vw-last-sync")), { timeout: 20_000 }).toBeTruthy();
  const session = await context.newCDPSession(page);
  await session.send("ServiceWorker.enable");
  await session.send("ServiceWorker.stopAllWorkers");
  await page.close();
}

/** 読んだノートの日時が入ると、編集できるようになる */
async function edit(page: Page) {
  await expect(async () => {
    await page.evaluate(() => (globalThis as any).client.runCommandByName("Vault: Edit note"));
    await expect(page.locator("[data-vw-inline-editing]")).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 20_000 });
}

/** 開いてから locator が出るまでに、出てはいけないもの（既定は「見つかりません」と、起動の失敗の案内）が一度も出ないこと */
async function neverUntil(page: Page, locator: Locator, never: Locator[] = [missing(page), bootFailed(page)]) {
  const seen = new Set<string>();
  while (!(await locator.isVisible())) {
    for (const item of never) if (await item.isVisible()) seen.add(String(item));
    await page.waitForTimeout(50);
  }
  expect([...seen]).toEqual([]);
}

test("a note newer than this device's list stays loading until it opens", async ({ context, page, server }) => {
  await visitedBefore(context, server);
  server.files["new.md"] = "# Fresh note";
  server.delay = 4000;
  await page.goto(server.url + "new");
  await expect(loading(page)).toBeVisible();
  await neverUntil(page, editor(page).getByText("Fresh note"));
});

test("a note that isn't on GitHub is called missing only after the answer", async ({ context, page, server }) => {
  await visitedBefore(context, server);
  server.delay = 3000;
  const before = server.treeRequests;
  await page.goto(server.url + "nothing");
  await expect(loading(page)).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(missing(page)).toHaveCount(0);
  await expect(missing(page)).toBeVisible({ timeout: 20_000 });
  expect(server.treeRequests).toBeGreaterThan(before);
  await expect(page.locator(".vw-page")).toContainText("isn't in your repository");
  await expect(page.getByRole("button", { name: "Reload" })).toBeVisible();
  await expect(page.getByText("Go to home")).toBeVisible();
});

// 「存在しません」を出したまま、外でノートができたら、操作なしで開く（確かめるのは画面が見えているときだけ）
test("the doesn't-exist screen opens the note by itself once it is created elsewhere", async ({ context, page, server }) => {
  test.setTimeout(120_000);
  await visitedBefore(context, server);
  await page.goto(server.url + "created-later");
  await expect(missing(page)).toBeVisible({ timeout: 30_000 });
  // 開いた直後の同期の知らせが落ち着いてから作る（知らせ頼みでなく、確かめ続けて開くことを確かめる）
  await page.waitForTimeout(5_000);
  const requestsBefore = server.treeRequests;
  server.files["created-later.md"] = "# Created later";
  await expect(editor(page)).toContainText("Created later", { timeout: 60_000 });
  await expect(missing(page)).toHaveCount(0);
  // 確かめる回数は少ない（10 秒間隔から延ばす）
  expect(server.treeRequests - requestsBefore).toBeLessThanOrEqual(4);
});

// 「再読み込み」: 押すと確かめ中の表示になり、押せなくなる。無ければ「存在しません」に戻り、できていれば開く
test("Reload on the doesn't-exist screen shows a checking state, then returns or opens the note", async ({ context, page, server }) => {
  test.setTimeout(120_000);
  await visitedBefore(context, server);
  await page.goto(server.url + "reload-me");
  await expect(missing(page)).toBeVisible({ timeout: 30_000 });
  server.delay = 1500;
  await page.getByRole("button", { name: "Reload" }).click();
  await expect(page.locator(".vw-page .vw-boot-spinner")).toBeVisible();
  await expect(page.getByRole("button", { name: "Reload" })).toHaveAttribute("aria-disabled", "true");
  await expect(missing(page)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Reload" })).toHaveAttribute("aria-disabled", "false");
  server.delay = 0;
  server.files["reload-me.md"] = "# Reloaded note";
  await page.getByRole("button", { name: "Reload" }).click();
  await expect(editor(page)).toContainText("Reloaded note", { timeout: 20_000 });
});

// GitHub の一覧に無いノートは、同期中を出し、あとから届けば操作なしで開く
test("a note that appears on GitHub while it is being checked opens without ever saying it doesn't exist", async ({ context, page, server }) => {
  await visitedBefore(context, server);
  server.delay = 3000;
  await page.goto(server.url + "late");
  await page.waitForTimeout(500);
  server.files["late.md"] = "# Late note";
  await neverUntil(page, editor(page).getByText("Late note"));
});

// Service Worker の準備が間に合わず、Worker の 404（確かめた印が無い）が返る場合
for (const late of ["note", "config"] as const) {
  for (const browser of ["new", "used before"] as const) {
    test("a late Service Worker (" + late + ", " + browser + " browser) shows neither message before the note", async ({ context, page, server }) => {
      server.late = late;
      if (browser === "used before") await visitedBefore(context, server);
      server.files["new.md"] = "# Fresh note\n\n" + "text\n\n".repeat(80) + "## Last part";
      server.delay = 4000;
      await page.goto(server.url + "new");
      await neverUntil(page, editor(page).getByText("Fresh note"), [missing(page), unconfirmed(page), bootFailed(page)]);
      if (late === "note") expect(server.unmarked).toBeGreaterThan(0);
      expect(server.reports.filter((body) => body.includes("NoteUnconfirmed"))).toHaveLength(0);
    });
  }
}

for (const failure of ["drop", "limit"] as const) {
  test("a first visit when GitHub fails (" + failure + ") ends with Reload, which opens the note", async ({ page, server }) => {
    server.tree = failure;
    await page.goto(server.url + "a");
    await neverUntil(page, unconfirmed(page));
    server.tree = "ok";
    await page.getByRole("button", { name: "Reload" }).click();
    await expect(editor(page)).toContainText("Note A", { timeout: 20_000 });
  });
}

test("a Service Worker that never gets ready ends with Reload", async ({ page, server }) => {
  server.late = "never";
  await page.goto(server.url + "a");
  await neverUntil(page, loading(page).getByText("Couldn't load Rootlore. Please try again."), [missing(page), unconfirmed(page)]);
  await expect(loading(page).getByRole("button", { name: "Reload" })).toBeVisible();
});

test("a short failure stays on the syncing screen until the note opens", async ({ context, page, server }) => {
  await visitedBefore(context, server);
  server.files["new.md"] = "# Fresh note";
  server.tree = "drop";
  await page.goto(server.url + "new");
  await expect(syncing(page)).toBeVisible({ timeout: 20_000 });
  server.tree = "ok";
  await neverUntil(page, editor(page).getByText("Fresh note"), [missing(page), unconfirmed(page), bootFailed(page)]);
});

test("leaving while it is syncing keeps the page that was opened next", async ({ context, page, server }) => {
  await visitedBefore(context, server);
  server.tree = "drop";
  await page.goto(server.url + "new");
  await expect(syncing(page)).toBeVisible({ timeout: 20_000 });
  await page.evaluate(() => (globalThis as any).client.navigate({ path: "a.md" }));
  await expect(editor(page)).toContainText("Note A");
  server.files["new.md"] = "# Fresh note";
  server.tree = "ok";
  await page.waitForTimeout(6000);
  await expect(editor(page)).toContainText("Note A");
  expect(page.url()).toBe(server.url + "a");
  expect(server.reports.filter((body) => body.includes("NoteUnconfirmed"))).toHaveLength(0);
});

for (const failure of ["drop", "limit", "forbidden"] as const) {
  test("a failed check (" + failure + ") offers Reload, which opens the note", async ({ context, page, server }) => {
    await visitedBefore(context, server);
    server.files["new.md"] = "# Fresh note";
    server.tree = failure;
    await page.goto(server.url + "new");
    await expect(syncing(page)).toBeVisible({ timeout: 20_000 });
    expect(server.reports.filter((body) => body.includes("NoteUnconfirmed"))).toHaveLength(0);
    await neverUntil(page, unconfirmed(page));
    await expect(syncing(page)).toHaveCount(0);
    await expect(loading(page)).toHaveCount(0);
    expect(page.url()).toBe(server.url + "new");
    await expect.poll(() => server.reports.filter((body) => body.includes("NoteUnconfirmed")).length).toBe(1);
    server.tree = "ok";
    await page.getByRole("button", { name: "Reload" }).click();
    await neverUntil(page, editor(page).getByText("Fresh note"));
  });
}

test("a session that ended goes to sign-in and keeps the note's address", async ({ context, page, server }) => {
  await visitedBefore(context, server);
  server.tree = "signed-out";
  await page.goto(server.url + "new");
  await page.waitForURL(/\/\.auth\?return=%2Fv%2Fnew/, { timeout: 20_000 });
});

test("a note kept on this device opens without waiting for GitHub, or without a connection", async ({ context, page, server }) => {
  await visitedBefore(context, server);
  server.tree = "drop";
  await page.goto(server.url + "a");
  await expect(editor(page)).toContainText("Note A", { timeout: 10_000 });
  await expect(unconfirmed(page)).toHaveCount(0);
  // 端末にあるフォルダとホームも、確かめられなくても開く
  await page.goto(server.url + "folder");
  await expect(editor(page)).toContainText("Notes", { timeout: 10_000 });
  await page.goto(server.url);
  await expect(page.getByRole("heading", { name: "Home", exact: true })).toBeVisible({ timeout: 10_000 });
  server.delay = 20_000;
  await page.goto(server.url + "a");
  await expect(editor(page)).toContainText("Note A", { timeout: 10_000 });
});

test("an unsaved draft survives a failed refresh and a reload", async ({ context, page, server }) => {
  await visitedBefore(context, server);
  await page.goto(server.url + "a");
  await expect(editor(page)).toContainText("Note A", { timeout: 20_000 });
  await edit(page);
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" my draft");
  await expect(editor(page)).toContainText("my draft");
  await page.waitForTimeout(600);
  server.tree = "limit";
  await page.evaluate(() => (globalThis as any).client.postServiceWorkerMessage({ type: "perform-space-sync" }));
  await page.waitForTimeout(1500);
  await expect(editor(page)).toContainText("my draft");
  page.on("dialog", (dialog) => void dialog.accept());
  await page.reload();
  await expect(editor(page)).toContainText("Note A", { timeout: 20_000 });
  await edit(page);
  await expect(editor(page)).toContainText("my draft");
});
