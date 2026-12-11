import { h } from "preact";
import { render } from "preact-render-to-string";
import { expect, test } from "vitest";
import type { Client } from "../client.ts";
import { showSignInToOpen, signInNeededFor, SignInToOpenView } from "./vault_web_sign_in_view.tsx";

function clientWith(connected: boolean | undefined, missingPageShown?: string) {
  return {
    bootConfig: { connected },
    getIndexRef: () => ({ path: "ホーム.md" }),
    contentManager: { missingPageShown },
  } as unknown as Client;
}

test("asks to sign in only when signed out, and never for home", () => {
  expect(signInNeededFor(clientWith(false), "Projects/sample-note")).toBe(true);
  expect(signInNeededFor(clientWith(false), "ホーム")).toBe(false);
  // ログイン済み、または判定が無いときは、これまでどおり「見つかりません」
  expect(signInNeededFor(clientWith(true), "Projects/sample-note")).toBe(false);
  expect(signInNeededFor(clientWith(undefined), "Projects/sample-note")).toBe(false);
});

test("the view shows only on the page that was opened as missing", () => {
  expect(showSignInToOpen(clientWith(false, "Projects/sample-note"), "Projects/sample-note.md")).toBe(true);
  // 見本のノートのように中身があって開けたページ（missingPageShown が付かない）には出さない
  expect(showSignInToOpen(clientWith(false, undefined), "はじめに.md")).toBe(false);
  expect(showSignInToOpen(clientWith(false, "Other"), "Projects/sample-note.md")).toBe(false);
  expect(showSignInToOpen(clientWith(true, "Projects/sample-note"), "Projects/sample-note.md")).toBe(false);
  expect(showSignInToOpen(clientWith(false, "ホーム"), "ホーム.md")).toBe(false);
  expect(showSignInToOpen(clientWith(false, "x"), undefined)).toBe(false);
});

test("the view links to sign-in with this note as the place to come back to", () => {
  const html = render(h(SignInToOpenView, { href: "https://app.example/v/Projects/sample-note" }));
  expect(html).toContain('href="/.auth?return=%2Fv%2FProjects%2Fsample-note"');
  expect(html).toMatch(/Sign in to open this note|ログインすると、このノートを開けます/);
  expect(html).not.toMatch(/Page not found|ページが見つかりません/);
});
