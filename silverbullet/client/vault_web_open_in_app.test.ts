import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { appLink, type Arrival, hasDesktopApp, readLinkTarget, saveLinkTarget, shouldOpenInApp } from "./vault_web_open_in_app.ts";

const base = "https://rootlore.app/v/";
const repo = { owner: "me", repo: "notes" };

test("既定はアプリ。ブラウザを選ぶと残り、アプリに戻すと消える", () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
  expect(readLinkTarget(undefined)).toBe("app");
  expect(readLinkTarget(storage)).toBe("app");
  saveLinkTarget(storage, "browser");
  expect(readLinkTarget(storage)).toBe("browser");
  saveLinkTarget(storage, "app");
  expect(readLinkTarget(storage)).toBe("app");
  expect(map.size).toBe(0);
});

test("アプリがあるのは Mac と Windows のパソコンだけ", () => {
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
  expect(hasDesktopApp({ userAgent: mac, maxTouchPoints: 0 })).toBe(true);
  expect(hasDesktopApp({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", maxTouchPoints: 10 })).toBe(true);
  // iPad は Mac と名乗る
  expect(hasDesktopApp({ userAgent: mac, maxTouchPoints: 5 })).toBe(false);
  expect(hasDesktopApp({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)", maxTouchPoints: 5 })).toBe(false);
  expect(hasDesktopApp({ userAgent: "Mozilla/5.0 (Linux; Android 16; Pixel 9)", maxTouchPoints: 5 })).toBe(false);
  expect(hasDesktopApp({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)", maxTouchPoints: 0 })).toBe(false);
  expect(hasDesktopApp(undefined)).toBe(false);
});

test("ノートの URL を、CLI の rootlore link と同じリンクにする", () => {
  // cli/src/main.rs の page_links のテストと同じリンク
  expect(appLink(`${base}2_Areas/%E4%BC%9A%E7%A4%BE/%E4%BA%8B%E6%A5%AD%20%E8%A8%88%E7%94%BB%3F100%25%2BA%26B%3DC`, base, repo)).toBe(
    "rootlore://open?repo=me/notes&page=2_Areas/%E4%BC%9A%E7%A4%BE/%E4%BA%8B%E6%A5%AD%20%E8%A8%88%E7%94%BB%3F100%25%2BA%26B%3DC.md",
  );
  expect(appLink(`${base}INDEX#heading`, base, repo)).toBe("rootlore://open?repo=me/notes&page=INDEX.md");
  // ログインしていないときは、リポジトリを付けない
  expect(appLink(`${base}INDEX`, base, null)).toBe("rootlore://open?page=INDEX.md");
});

test("アプリが受け付ける名前だけをリンクにする（CLI・アプリと同じ例）", () => {
  const lines = readFileSync(new URL("../../cli/src/linkable_cases.txt", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => /^(ok|no)\t.*\.md$/.test(line));
  expect(lines.length).toBeGreaterThan(30);
  for (const line of lines) {
    const [expected, path] = line.split("\t") as [string, string];
    const href = base + path.slice(0, -3).split("/").map(encodeURIComponent).join("/");
    expect(appLink(href, base, repo) !== undefined, path).toBe(expected === "ok");
  }
});

test("ホームやアプリのページ、よその場所はリンクにしない", () => {
  for (const href of [
    base,
    `${base}${encodeURIComponent("ホーム")}`,
    `${base}Library/Std/Rootlore/%E8%A8%AD%E5%AE%9A`,
    `${base}photo.png`,
    `${base}%E3`,
    "https://rootlore.app/",
    "https://example.com/v/INDEX",
  ]) {
    expect(appLink(href, base, repo, "ホーム"), href).toBeUndefined();
  }
});

test("外から開いたときだけ、アプリで開く", () => {
  const outside: Arrival = {
    target: "app",
    supported: true,
    embedded: false,
    navigation: "navigate",
    referrer: "",
    origin: "https://rootlore.app",
    path: "/v/INDEX",
    lastPath: null,
  };
  expect(shouldOpenInApp(outside)).toBe(true);
  expect(shouldOpenInApp({ ...outside, referrer: "https://github.com/" })).toBe(true);
  expect(shouldOpenInApp({ ...outside, referrer: "https://rootlore.app.example.com/" })).toBe(true);
  expect(shouldOpenInApp({ ...outside, lastPath: "/v/Other" })).toBe(true);

  expect(shouldOpenInApp({ ...outside, target: "browser" })).toBe(false);
  expect(shouldOpenInApp({ ...outside, supported: false })).toBe(false);
  expect(shouldOpenInApp({ ...outside, embedded: true })).toBe(false);
  expect(shouldOpenInApp({ ...outside, navigation: "reload" })).toBe(false);
  expect(shouldOpenInApp({ ...outside, navigation: "back_forward" })).toBe(false);
  // Rootlore の中のリンクを新しいタブで開いた
  expect(shouldOpenInApp({ ...outside, referrer: "https://rootlore.app/v/Other" })).toBe(false);
  // GitHub でログインして、同じノートに戻った
  expect(shouldOpenInApp({ ...outside, referrer: "https://github.com/", lastPath: "/v/INDEX" })).toBe(false);
});

/** ブラウザの代わり。読み込みごとに import し直す（1回の読み込みで1度だけ、を確かめるため） */
async function load(options: { visibility?: string; stored?: Record<string, string>; session?: Map<string, string> } = {}) {
  vi.resetModules();
  const target = new EventTarget();
  const doc = new EventTarget() as EventTarget & Record<string, unknown>;
  const launched: string[] = [];
  Object.assign(doc, {
    baseURI: base,
    referrer: "",
    visibilityState: options.visibility ?? "visible",
    body: { append: (frame: { src: string }) => launched.push(frame.src) },
    createElement: () => ({ setAttribute: () => {} }),
  });
  const session = options.session ?? new Map<string, string>();
  const location = new URL(`${base}INDEX`);
  const win = {};
  vi.stubGlobal("window", Object.assign(win, { top: win }));
  vi.stubGlobal("document", doc);
  vi.stubGlobal("location", location);
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", maxTouchPoints: 0 });
  vi.stubGlobal("localStorage", { getItem: (key: string) => options.stored?.[key] ?? null });
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => session.get(key) ?? null,
    setItem: (key: string, value: string) => void session.set(key, value),
  });
  vi.stubGlobal("performance", { getEntriesByType: () => [{ type: "navigate" }] });
  vi.stubGlobal("addEventListener", target.addEventListener.bind(target));
  vi.stubGlobal("removeEventListener", target.removeEventListener.bind(target));
  const module = await import("./vault_web_open_in_app.ts");
  module.noteArrival(false);
  return { module, launched, location, target, doc, session };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("1回の読み込みで1度だけ起動する。同じタブに戻ってきた同じノートでは起動しない", async () => {
  vi.useFakeTimers();
  const first = await load();
  first.module.openArrivalInApp(repo);
  first.module.openArrivalInApp(repo);
  expect(first.launched).toEqual(["rootlore://open?repo=me/notes&page=INDEX.md"]);

  const back = await load({ session: first.session });
  back.module.openArrivalInApp(repo);
  expect(back.launched).toEqual([]);
});

test("ブラウザを選んでいるとき、別のノートへ移ったあとは起動しない", async () => {
  const browser = await load({ stored: { "vw-open-links-in": "browser" } });
  browser.module.openArrivalInApp(repo);
  expect(browser.launched).toEqual([]);

  const moved = await load();
  moved.location.pathname = "/v/Other";
  moved.module.openArrivalInApp(repo);
  expect(moved.launched).toEqual([]);
});

test("裏のタブでは、見えるまで待つ", async () => {
  vi.useFakeTimers();
  const { module, launched, doc } = await load({ visibility: "hidden" });
  module.openArrivalInApp(null);
  expect(launched).toEqual([]);
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(launched).toEqual(["rootlore://open?page=INDEX.md"]);
});

test("画面が切り替わらなければ、もう一度開く道を渡す。切り替われば何も出さない", async () => {
  vi.useFakeTimers();
  const stuck = await load();
  stuck.module.openArrivalInApp(repo);
  await vi.advanceTimersByTimeAsync(3000);
  (await stuck.module.appNotOpened)();
  expect(stuck.launched).toHaveLength(2);

  const opened = await load();
  const notice = vi.fn();
  void opened.module.appNotOpened.then(notice);
  opened.module.openArrivalInApp(repo);
  opened.target.dispatchEvent(new Event("blur"));
  await vi.advanceTimersByTimeAsync(3000);
  expect(notice).not.toHaveBeenCalled();
});
