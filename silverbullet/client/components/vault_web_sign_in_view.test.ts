import { h } from "preact";
import { render } from "preact-render-to-string";
import { expect, test } from "vitest";
import type { Client } from "../client.ts";
import { showSignInToOpen, SignInToOpenView } from "./vault_web_sign_in_view.tsx";
import { VaultWebPageView } from "./vault_web_dialogs.tsx";

function clientWith(signInShown: string | undefined, missingPageShown: string | undefined) {
  return { contentManager: { signInShown, missingPageShown } } as unknown as Client;
}

test("the view shows only on the page content_manager opened with the sign-in prompt", () => {
  expect(showSignInToOpen(clientWith("Projects/sample-note", "Projects/sample-note"), "Projects/sample-note.md")).toBe(true);
  // 見本のノートのように中身があって開けたページ、ログイン済みの「見つかりません」には出さない
  expect(showSignInToOpen(clientWith(undefined, undefined), "はじめに.md")).toBe(false);
  expect(showSignInToOpen(clientWith(undefined, "Projects/sample-note"), "Projects/sample-note.md")).toBe(false);
  expect(showSignInToOpen(clientWith("Other", "Other"), "Projects/sample-note.md")).toBe(false);
  // 起動直後の開き直し（client.ts）が missingPageShown を外しても、開き直すまで案内を出し続ける
  expect(showSignInToOpen(clientWith("Projects/sample-note", undefined), "Projects/sample-note.md")).toBe(true);
  expect(showSignInToOpen(clientWith("x", "x"), undefined)).toBe(false);
});

test("the view links to sign-in with this note as the place to come back to", () => {
  const html = render(h(SignInToOpenView, { href: "https://app.example/v/Projects/sample-note" }));
  expect(html).toContain('href="/.auth?return=%2Fv%2FProjects%2Fsample-note"');
  expect(html).toMatch(/Sign in to open this note|ログインすると、このノートを開けます/);
  expect(html).not.toMatch(/Page not found|ページが見つかりません|doesn.t exist|存在しません/);
});

// 本文の代わりに出す場所（VaultWebPageView）を通して、出るページと出ないページを確かめる
test("the page view shows the prompt in place of the note body, and nothing for other pages", () => {
  const client = (signInShown: string | undefined) =>
    ({
      bootConfig: { connected: false },
      contentManager: { signInShown, missingPageShown: signInShown },
    }) as unknown as Client;
  const shown = render(h(VaultWebPageView, { client: client("Projects/sample-note"), path: "Projects/sample-note.md" }));
  expect(shown).toContain('vw-page vw-status');
  expect(shown).toContain('href="/.auth');
  expect(render(h(VaultWebPageView, { client: client(undefined), path: "はじめに.md" }))).toBe("");
});
