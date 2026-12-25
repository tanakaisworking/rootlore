// ノートの URL を直接開いたとき、GitHub で確かめ終わるまで「見つかりません」と言わないこと。
// ビルドした画面（リポジトリの dist/）をそのまま開くので、先に根で npm run build をしておく
import { type BrowserContext, expect, type Page, test as base } from "@playwright/test";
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
const missing = (page: Page) => editor(page).getByText("Page not found");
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

/** 開いてから locator が出るまで、「見つかりません」が一度も出ないこと */
async function neverMissingUntil(page: Page, locator: ReturnType<typeof editor>) {
  let seen = false;
  while (!(await locator.isVisible())) {
    seen ||= await missing(page).isVisible();
    await page.waitForTimeout(50);
  }
  expect(seen).toBe(false);
}

test("a note newer than this device's list stays loading until it opens", async ({ context, page, server }) => {
  await visitedBefore(context, server);
  server.files["new.md"] = "# Fresh note";
  server.delay = 4000;
  await page.goto(server.url + "new");
  await expect(loading(page)).toBeVisible();
  await neverMissingUntil(page, editor(page).getByText("Fresh note"));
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
  await expect(editor(page)).toContainText("isn't in your GitHub repository");
  await expect(editor(page).getByText("Go to home")).toBeVisible();
});

for (const failure of ["drop", "limit", "forbidden"] as const) {
  test("a failed check (" + failure + ") offers Reload, which opens the note", async ({ context, page, server }) => {
    await visitedBefore(context, server);
    server.files["new.md"] = "# Fresh note";
    server.tree = failure;
    await page.goto(server.url + "new");
    await neverMissingUntil(page, unconfirmed(page));
    await expect(loading(page)).toHaveCount(0);
    expect(page.url()).toBe(server.url + "new");
    await expect.poll(() => server.reports.filter((body) => body.includes("NoteUnconfirmed")).length).toBe(1);
    server.tree = "ok";
    await page.getByRole("button", { name: "Reload" }).click();
    await neverMissingUntil(page, editor(page).getByText("Fresh note"));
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
