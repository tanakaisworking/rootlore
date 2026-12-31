import { h } from "preact";
import { render } from "preact-render-to-string";
import { expect, test, vi } from "vitest";
import type { Client } from "../client.ts";
import type { CommandHook } from "../plugos/hooks/command.ts";
import type { Command } from "../types/command.ts";
import {
  SignInStatus,
  SidebarFooterButtons,
  applyFontSize,
  fetchLogin,
  readColorScheme,
  readFontSize,
  readRepoDetails,
  registerVaultWebDialogCommands,
  settingsScrollTargetId,
  vaultWebPageFor,
  vaultWebPageText,
  vaultWebTopBarName,
} from "./vault_web_dialogs.tsx";
import { FEEDBACK_ISSUE_URL, FEEDBACK_WEB_URL, FeedbackView, sendFeedback } from "./vault_web_feedback_view.tsx";

test("文字の大きさは、残していなければ標準。知らない値も標準", () => {
  const store = (value: string | null) => ({ getItem: () => value });
  expect(readFontSize(undefined)).toBe("normal");
  expect(readFontSize(store(null))).toBe("normal");
  expect(readFontSize(store("large"))).toBe("large");
  expect(readFontSize(store("huge"))).toBe("normal");
});

test("配色は、残していなければ端末に合わせる", () => {
  const store = (value: string | null) => ({ getItem: () => value });
  expect(readColorScheme(undefined)).toBe("auto");
  expect(readColorScheme(store("dark"))).toBe("dark");
  expect(readColorScheme(store("blue"))).toBe("auto");
});

test("文字の大きさは html の属性で切り替え、標準なら属性を消す", () => {
  const root = { dataset: {} as Record<string, string> } as HTMLElement;
  applyFontSize("small", root);
  expect(root.dataset.vwFontSize).toBe("small");
  applyFontSize("normal", root);
  expect(root.dataset.vwFontSize).toBeUndefined();
});

test("ログイン名は /.auth/me から読む。読めなければ error", async () => {
  const ok = vi.fn(async () => Response.json({ login: "octocat" }));
  expect(await fetchLogin(ok as typeof fetch)).toEqual({ status: "ok", login: "octocat" });
  expect(ok).toHaveBeenCalledWith("/.auth/me", { cache: "no-store" });

  const loggedOut = async () => Response.json({ error: "login" }, { status: 401 });
  expect(await fetchLogin(loggedOut as typeof fetch)).toEqual({ status: "error" });

  const offline = async () => {
    throw new TypeError("Failed to fetch");
  };
  expect(await fetchLogin(offline as typeof fetch)).toEqual({ status: "error" });
});

test("リポジトリの情報が 401 のままなら、ログイン切れと更新できない状態を分け、5xx や通信の失敗とも分ける", async () => {
  const info = { private: true, description: null, html_url: "https://github.com/me/notes", pushed_at: null };
  expect(await readRepoDetails(Response.json(info))).toEqual(info);
  expect(await readRepoDetails(Response.json({ error: "login" }, { status: 401 }))).toBe("signedOut");
  expect(await readRepoDetails(Response.json({ error: "refresh" }, { status: 401 }))).toBe("refreshFailed");
  expect(await readRepoDetails(new Response("<!doctype html>", { status: 401 }))).toBe("refreshFailed");
  expect(await readRepoDetails(new Response("bad gateway", { status: 502 }))).toBeNull();
  expect(await readRepoDetails(new Response(null, { status: 404 }))).toBeNull();
});

test("GitHub に繋がらないときは「ログインしています」と出さず、同期できないことと、ログインし直すボタンを出す", () => {
  const href = "https://rootlore.app/v/Library/Std/Rootlore/account";
  const relogin = 'href="/.auth/login?return=%2Fv%2FLibrary%2FStd%2FRootlore%2Faccount"';
  const status = (repoDetails: Parameters<typeof SignInStatus>[0]["repoDetails"]) => render(h(SignInStatus, { repoDetails, href }));

  const expired = status("signedOut");
  expect(expired).toContain('role="alert"');
  expect(expired).toContain("ログインの有効期限が切れた");
  expect(expired).toContain(relogin);
  expect(expired).not.toContain("ログインしています");

  const stuck = status("refreshFailed");
  expect(stuck).toContain("ログインを更新できない");
  expect(stuck).toContain(relogin);
  expect(stuck).not.toContain("ログインしています");

  // 一時的な失敗（5xx・通信）、読み込み中、読めたときは、ふつうの表示
  for (const repoDetails of [null, undefined, { private: true, description: null, html_url: "", pushed_at: null }]) {
    const html = status(repoDetails);
    expect(html).toContain("ログインしています");
    expect(html).not.toContain("/.auth/login");
  }
});

test("コマンドからも開ける。ポップアップではなく、ページとして開く", async () => {
  const commands: Command[] = [];
  const hook = {
    registerCommand: (command: Command) => commands.push(command),
  } as unknown as CommandHook;
  const navigate = vi.fn(async () => {});
  registerVaultWebDialogCommands({ navigate } as unknown as Client, hook);
  expect(commands.map((c) => c.name)).toEqual(["Vault: Settings", "Vault: Account", "Vault: Share", "Vault: Skills", "Vault: Feedback", "Vault: Update History", "Vault: Stats"]);
  for (const command of commands) await command.run!();
  const paths = navigate.mock.calls.map((call: any[]) => call[0].path);
  expect(paths.map(vaultWebPageFor)).toEqual(["settings", "account", "share", "skills", "feedback", "updates", "stats"]);
});

test("設定とアカウントのページは同梱のページの下に置き、タイトル欄には名前だけが出る", () => {
  expect(vaultWebPageFor("Library/Std/Rootlore/設定.md")).toBe("settings");
  expect(vaultWebPageFor("Library/Std/Rootlore/アカウント.md")).toBe("account");
  expect(vaultWebPageFor("Library/Std/Rootlore/紹介.md")).toBe("share");
  // vault に同じ名前のノートがあっても、そちらはふつうのノート
  expect(vaultWebPageFor("設定.md")).toBeUndefined();
  expect(vaultWebPageFor(undefined)).toBeUndefined();
  expect(vaultWebPageText("settings")).toBe("# 設定\n");
  expect(vaultWebPageText("share")).toBe("# 紹介\n");
  expect(vaultWebPageFor("Library/Std/Rootlore/要望.md")).toBe("feedback");
  // アカウント・スキル・要望は設定の画面の中の欄なので、タイトル欄の名前は「設定」
  expect(vaultWebPageText("feedback")).toBe("# 設定\n");
  expect(vaultWebPageText("account")).toBe("# 設定\n");
  expect(vaultWebPageText("skills")).toBe("# 設定\n");
});

test("アカウント・スキル・要望のページを開いているときは、左下の設定のボタンが選択中になる", () => {
  for (const file of ["アカウント", "スキル", "要望"]) {
    const client = { ui: { viewState: { current: { path: `Library/Std/Rootlore/${file}.md` } } } } as unknown as Client;
    const html = render(h(SidebarFooterButtons, { client }));
    expect(html).toMatch(/aria-label="設定"[^>]*aria-current="page"|aria-current="page"[^>]*aria-label="設定"/);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
  }
});

test("上部のバーのファイル名は、ファイルでないページでは空にする", () => {
  // 統計のページを開いているときは、統計のボタンだけが選択中になる
  {
    const client = { ui: { viewState: { current: { path: "Library/Std/Rootlore/統計.md" } } } } as unknown as Client;
    const html = render(h(SidebarFooterButtons, { client }));
    expect(html).toMatch(/aria-label="統計"[^>]*aria-current="page"|aria-current="page"[^>]*aria-label="統計"/);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
  }
  expect(vaultWebTopBarName("Library/Std/Rootlore/設定.md", "ホーム.md", undefined)).toBe("");
  expect(vaultWebTopBarName("Library/Std/Rootlore/アカウント.md", "ホーム.md", undefined)).toBe("");
  expect(vaultWebTopBarName("Library/Std/Rootlore/紹介.md", "ホーム.md", undefined)).toBe("");
  // GitHub から作ったホームは空、vault の「ホーム」のノートなら名前を出す
  expect(vaultWebTopBarName("ホーム.md", "ホーム.md", "ホーム")).toBe("");
  expect(vaultWebTopBarName("ホーム.md", "ホーム.md", undefined)).toBe("ホーム");
  // ふつうのノートは呼ぶ側がノート名を出す
  expect(vaultWebTopBarName("Projects/plan.md", "ホーム.md", "ホーム")).toBeUndefined();
});


test("要望アイコンはページとして開き、GitHub を直接開かない", () => {
  const html = render(h(SidebarFooterButtons, { client: { ui: { viewState: {} } } as Client }));
  expect(html).not.toContain("github.com");
  expect(html).not.toContain('target="_blank"');
  // 設定・統計・紹介の3つだけ。スキル・アカウント・要望は設定の中から開く
  expect(html.match(/<button/g)).toHaveLength(3);
  expect(html).toContain('aria-label="設定"');
  expect(html).toContain('aria-label="統計"');
  // 統計は設定の隣
  expect(html.indexOf('aria-label="統計"')).toBeGreaterThan(html.indexOf('aria-label="設定"'));
  expect(html.indexOf('aria-label="統計"')).toBeLessThan(html.indexOf('aria-label="紹介"'));
  expect(html).toContain('aria-label="紹介"');
  for (const label of ["スキル", "アカウント", "要望"]) expect(html).not.toContain(`aria-label="${label}"`);
});

test("要望のページは、フォームと GitHub の Issue の2つを並べる", () => {
  const html = render(h(FeedbackView, { desktop: false }));
  expect(html).toContain(FEEDBACK_ISSUE_URL);
  expect(html).toContain('target="_blank"');
  expect(html).toContain('rel="noopener noreferrer"');
  // フォームは送信ボタンが1つ。何も書いていないうちは押せない
  expect(html).toContain("<form");
  expect(html).toContain("<textarea");
  expect(html.match(/<button/g)).toHaveLength(1);
  expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled/);
  expect(html).not.toContain("準備中");
});

test("デスクトップ版では、フォームの代わりにブラウザ版へ案内する", () => {
  const html = render(h(FeedbackView, { desktop: true }));
  expect(html).not.toContain("<form");
  expect(html).toContain(FEEDBACK_WEB_URL);
  expect(html).toContain(FEEDBACK_ISSUE_URL);
});

test("要望のフォームは /api/feedback に JSON で送り、結果を画面の状態で返す", async () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 201 }));
  vi.stubGlobal("fetch", fetchMock);
  try {
    expect(await sendFeedback("https://app.example/v/", "検索を速く")).toBe("sent");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://app.example/v/api/feedback");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ message: "検索を速く" });

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect(await sendFeedback("https://app.example/v", "x")).toBe("login");
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
    expect(await sendFeedback("https://app.example/v", "x")).toBe("error");
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    expect(await sendFeedback("https://app.example/v", "x")).toBe("error");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("コマンドと直接のアドレスで着く欄は、ページと接続の有無で決まる", () => {
  expect(settingsScrollTargetId("settings", true)).toBeUndefined();
  expect(settingsScrollTargetId("account", true)).toBe("vw-settings-account");
  // 未接続の人は、ログインの入口（接続の欄）へ着く
  expect(settingsScrollTargetId("account", false)).toBe("vw-settings-connect");
  expect(settingsScrollTargetId("skills", false)).toBe("vw-settings-skills");
  expect(settingsScrollTargetId("feedback", true)).toBe("vw-settings-feedback");
});
