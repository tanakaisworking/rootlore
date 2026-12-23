import { expect, test, vi } from "vitest";
import {
  hasConnectedBefore,
  isHomePath,
  markOnboardingDone,
  onboardingKey,
  onboardingOpenEvent,
  onboardingKeyAction,
  onboardingSlides,
  openOnboarding,
  rememberConnected,
  shouldShowOnboarding,
} from "./vault_web_onboarding.ts";

const home = { path: "/v/", search: "", framed: false };
const empty = { getItem: () => null };
const done = {
  getItem: (key: string) => (key === onboardingKey ? "done" : null),
};

test("まだつないでいない人が、ホームを開いたときだけ出す", () => {
  expect(shouldShowOnboarding({ connected: false }, empty, home)).toBe(true);
  expect(
    shouldShowOnboarding({ connected: false }, empty, { ...home, path: "/v" }),
  ).toBe(true);
  expect(
    shouldShowOnboarding({ connected: false }, empty, { ...home, path: "/" }),
  ).toBe(true);
});

test("つないである人と、判定が無いとき（接続の判定を返さない口）には出さない", () => {
  expect(shouldShowOnboarding({ connected: true }, empty, home)).toBe(false);
  expect(shouldShowOnboarding({}, empty, home)).toBe(false);
});

test("見終えた・飛ばした人（済みの印がある人）には出さない", () => {
  expect(shouldShowOnboarding({ connected: false }, done, home)).toBe(false);
});

test("ノートのリンクから来た人には、読む前に案内を出さない", () => {
  const note = { ...home, path: "/v/Projects/sample-note" };
  expect(shouldShowOnboarding({ connected: false }, empty, note)).toBe(false);
  expect(
    shouldShowOnboarding({ connected: false }, empty, {
      ...home,
      path: "/v/%E3%81%AF%E3%81%98%E3%82%81%E3%81%AB",
    }),
  ).toBe(false);
});

test("自動テスト（?headless）・別の画面の中では出さない", () => {
  expect(
    shouldShowOnboarding({ connected: false }, empty, {
      ...home,
      search: "?headless",
    }),
  ).toBe(false);
  expect(
    shouldShowOnboarding({ connected: false }, empty, {
      ...home,
      search: "?a=1&headless=1",
    }),
  ).toBe(false);
  expect(
    shouldShowOnboarding({ connected: false }, empty, {
      ...home,
      framed: true,
    }),
  ).toBe(false);
});

test("つないである起動では済みの印を残し、つないでいない起動では残さない", () => {
  const connectedStore = vi.fn();
  rememberConnected({ connected: true }, { setItem: connectedStore });
  expect(connectedStore).toHaveBeenCalledWith(onboardingKey, "done");
  const noFlag = vi.fn();
  rememberConnected({ connected: false }, { setItem: noFlag });
  expect(noFlag).not.toHaveBeenCalled();
  // 接続の判定を返さない口（connected が無い）は、つないである側として扱う
  const unknown = vi.fn();
  rememberConnected({}, { setItem: unknown });
  expect(unknown).toHaveBeenCalled();
});

test("保存の読み書きが例外になるブラウザでも、落ちずに出さない側へ倒す", () => {
  const blocked = {
    getItem: () => {
      throw new Error("blocked");
    },
  };
  expect(shouldShowOnboarding({ connected: false }, blocked, home)).toBe(false);
  expect(() =>
    markOnboardingDone({
      setItem: () => {
        throw new Error("blocked");
      },
    }),
  ).not.toThrow();
});

test("ホームの URL だけがホーム", () => {
  expect(isHomePath("/v/")).toBe(true);
  expect(isHomePath("/v/.auth")).toBe(false);
  expect(isHomePath("/v/Library/Std/Rootlore/設定.md")).toBe(false);
});

test("済みの印を残す", () => {
  const setItem = vi.fn();
  markOnboardingDone({ setItem });
  expect(setItem).toHaveBeenCalledWith(onboardingKey, "done");
});

test("設定の「使い方を見る」は、案内を開く合図を出す", () => {
  const dispatchEvent = vi.fn();
  openOnboarding({ dispatchEvent });
  expect((dispatchEvent.mock.calls[0]![0] as Event).type).toBe(
    onboardingOpenEvent,
  );
});

test("3画面で、日本語と英語の文言がそろい、まだ無い機能（共有・公開・完全同期）を約束しない", () => {
  for (const lang of ["ja", "en"] as const) {
    const slides = onboardingSlides((ja, en) => (lang === "ja" ? ja : en));
    expect(slides.map((s) => s.art)).toEqual(["hub", "history", "connect"]);
    for (const s of slides) {
      expect(s.title.length).toBeGreaterThan(0);
      expect(s.body.length).toBeGreaterThan(0);
      expect(`${s.title}${s.body}`).not.toMatch(
        /完全同期|共有|公開|メンバー|リンクで|share|publish|real-time|realtime|sync/i,
      );
    }
  }
});

test("保存を使えないブラウザ（localStorage に触れない）では、案内を出さない", () => {
  expect(shouldShowOnboarding({ connected: false }, undefined, home)).toBe(
    false,
  );
});

const key = (over: Partial<Parameters<typeof onboardingKeyAction>[0]>) =>
  onboardingKeyAction({
    key: "Tab",
    shiftKey: false,
    index: 1,
    count: 3,
    inside: true,
    atFirst: false,
    atLast: false,
    otherModalOpen: false,
    ...over,
  });

test("Esc で閉じ、←→ で画面を移す（端では動かさない）", () => {
  expect(key({ key: "Escape" })).toBe("close");
  expect(key({ key: "ArrowRight" })).toBe("next");
  expect(key({ key: "ArrowLeft" })).toBe("back");
  expect(key({ key: "ArrowRight", index: 2 })).toBeUndefined();
  expect(key({ key: "ArrowLeft", index: 0 })).toBeUndefined();
});

test("Tab は案内の中を回り、外にあるときは案内の中へ戻す", () => {
  expect(key({ atLast: true })).toBe("focus-first");
  expect(key({ shiftKey: true, atFirst: true })).toBe("focus-last");
  expect(key({})).toBeUndefined();
  expect(key({ inside: false })).toBe("focus-first");
  expect(key({ inside: false, shiftKey: true })).toBe("focus-last");
});

test("ほかのモーダル（検索・確認）が前面にあるときは、キーを奪わない", () => {
  for (const k of ["Escape", "Tab", "ArrowRight"])
    expect(
      key({ key: k, otherModalOpen: true, inside: false }),
    ).toBeUndefined();
});

const none = "github:unknown/none";

test("つないでいない（記録もない）人だけが、初めての人", () => {
  expect(hasConnectedBefore({ connected: false, spaceFolderPath: none })).toBe(
    false,
  );
  expect(hasConnectedBefore({ connected: false })).toBe(false);
  expect(
    hasConnectedBefore({
      connected: true,
      spaceFolderPath: "github:example/notes",
    }),
  ).toBe(true);
  expect(hasConnectedBefore({})).toBe(true);
});

test("リポジトリの記録が残っている人（ログインの期限が切れただけ）には出さず、印を残す", () => {
  const boot = { connected: false, spaceFolderPath: "github:example/notes" };
  expect(hasConnectedBefore(boot)).toBe(true);
  expect(shouldShowOnboarding(boot, empty, home)).toBe(false);
  const setItem = vi.fn();
  rememberConnected(boot, { setItem });
  expect(setItem).toHaveBeenCalledWith(onboardingKey, "done");
});

test("記録も消えている人（初めての人と見分けられない）には、1回出す", () => {
  const boot = { connected: false, spaceFolderPath: none };
  expect(shouldShowOnboarding(boot, empty, home)).toBe(true);
  const setItem = vi.fn();
  rememberConnected(boot, { setItem });
  expect(setItem).not.toHaveBeenCalled();
});

test("Worker が未接続のときに返す設定の応答（形そのまま）は、初めての人と判定する", () => {
  // worker/index.ts の .config の未接続の応答。値を変えたら、ここと hasConnectedBefore を合わせて直す
  const workerDisconnected = JSON.parse(
    '{"connected":false,"spaceFolderPath":"github:unknown/none","spaceName":"Rootlore","githubRepo":null}',
  );
  expect(hasConnectedBefore(workerDisconnected)).toBe(false);
});
