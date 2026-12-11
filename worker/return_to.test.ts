import { expect, test } from "vitest";
import { returnCookieValue, safeReturnPath } from "./return_to";

test("accepts note paths under /v/, keeping the encoded name and the #heading", () => {
  expect(safeReturnPath("/v/Projects/sample-note")).toBe("/v/Projects/sample-note");
  expect(safeReturnPath("/v/%E3%83%95%E3%82%A9%E3%83%AB%E3%83%80/%E3%83%A1%E3%83%A2#%E8%A6%8B%E5%87%BA%E3%81%97"))
    .toBe("/v/%E3%83%95%E3%82%A9%E3%83%AB%E3%83%80/%E3%83%A1%E3%83%A2#%E8%A6%8B%E5%87%BA%E3%81%97");
  // 生の日本語は %XX に整える
  expect(safeReturnPath("/v/フォルダ/メモ")).toBe("/v/%E3%83%95%E3%82%A9%E3%83%AB%E3%83%80/%E3%83%A1%E3%83%A2");
  expect(safeReturnPath("/v/")).toBe("/v/");
  // ?以降は戻し先に要らないので落とす
  expect(safeReturnPath("/v/Projects/sample-note?x=1#h")).toBe("/v/Projects/sample-note#h");
});

test("refuses anything that could leave the site", () => {
  for (const raw of [
    "https://evil.example/v/x",
    "http://evil.example",
    "//evil.example/v/x",
    "/\\evil.example",
    "\\\\evil.example",
    "/v\\..\\..\\evil",
    "/v/\\evil.example",
    "javascript:alert(1)",
    " /v/x",
    "/v/x\r\nSet-Cookie: a=b",
    "/v/x\u0000",
    "/v/x\u007f",
    "v/x",
    "/vx",
    "/v",
    "",
  ]) {
    expect(safeReturnPath(raw), raw).toBeUndefined();
  }
  expect(safeReturnPath(undefined)).toBeUndefined();
  expect(safeReturnPath(["/v/x"])).toBeUndefined();
  expect(safeReturnPath("/v/" + "a".repeat(5000))).toBeUndefined();
});

test("refuses paths that climb out of /v/ or point back at sign-in or the app's own endpoints", () => {
  for (const raw of [
    "/v/../.auth",
    "/v/%2e%2e/.auth",
    "/v/%2E%2E/%2E%2E/evil",
    "/v/.auth",
    "/v/.auth/login",
    "/v/%2eauth",
    "/v/.config",
    "/v/.fs/x.md",
    "/v/api/gh/user",
    "/v/api/feedback",
    "/v/api/errors",
    "/v/%E3%81",
  ]) {
    expect(safeReturnPath(raw), raw).toBeUndefined();
  }
  // api という名前のフォルダのノートは戻せる
  expect(safeReturnPath("/v/api/sample-note")).toBe("/v/api/sample-note");
});

test("long Japanese note paths fit: as long as CLI and MCP make links for (1024 bytes)", () => {
  const name = "メ".repeat(340); // 1020 バイト
  const path = safeReturnPath("/v/" + encodeURIComponent(name));
  expect(path).toBe("/v/" + encodeURIComponent(name));
  // Cookie には日本語のまま入れて短くし、読み戻すと同じ場所になる
  const value = returnCookieValue(path!);
  expect(value).toBe("/v/" + name);
  expect(encodeURIComponent(value!).length).toBeLessThan(3800);
  expect(safeReturnPath(value)).toBe(path);
});

test("the cookie form keeps escaped symbols as they are, and gives up on what can't fit", () => {
  expect(returnCookieValue("/v/50%25/a%2Fb#%E8%A6%8B")).toBe("/v/50%25/a%2Fb#見");
  expect(safeReturnPath(returnCookieValue("/v/50%25/a%2Fb#%E8%A6%8B"))).toBe("/v/50%25/a%2Fb#%E8%A6%8B");
  // 壊れた %XX は戻さない
  expect(returnCookieValue("/v/%E3%81")).toBe("/v/%E3%81");
  expect(returnCookieValue("/v/" + "%20".repeat(1300))).toBeUndefined();
});
