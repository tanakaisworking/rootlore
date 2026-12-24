import { expect, test } from "vitest";
import wranglerConfig from "../wrangler.jsonc?raw";
import { legalLinks, REPORT_URL, TERMS_URL } from "./legal";

test("LEGAL_HOST と同じホストのときだけ true（大文字小文字・ポートは問わず、サブドメインは別）", () => {
  expect(legalLinks({ LEGAL_HOST: "rootlore.app" }, "https://rootlore.app/s/abc")).toBe(true);
  expect(legalLinks({ LEGAL_HOST: "Rootlore.App" }, "https://ROOTLORE.app/")).toBe(true);
  expect(legalLinks({ LEGAL_HOST: "127.0.0.1" }, "http://127.0.0.1:8790/")).toBe(true);
  expect(legalLinks({ LEGAL_HOST: "rootlore.app" }, "https://notes.example.com/")).toBe(false);
  expect(legalLinks({ LEGAL_HOST: "rootlore.app" }, "https://evil.rootlore.app/")).toBe(false);
  expect(legalLinks({ LEGAL_HOST: "rootlore.app" }, "https://rootlore.app.evil.test/")).toBe(false);
});

test("未設定・空なら常に false（自分のサーバー）、URL が壊れていても落ちない", () => {
  expect(legalLinks({}, "https://rootlore.app/")).toBe(false);
  expect(legalLinks({ LEGAL_HOST: "" }, "https://rootlore.app/")).toBe(false);
  expect(legalLinks({ LEGAL_HOST: "rootlore.app" }, "not a url")).toBe(false);
});

test("wrangler.jsonc の LEGAL_HOST は、本番の rootlore.app で true になる書き方（URL や末尾の /、空白が混ざると、リンクが黙って消える）", () => {
  const value = /"LEGAL_HOST":\s*"([^"]*)"/.exec(wranglerConfig)?.[1];
  expect(value).toBe("rootlore.app");
  expect(legalLinks({ LEGAL_HOST: value }, "https://rootlore.app/s/abc")).toBe(true);
});

test("規約の URL は rootlore.app の /terms と、その #contact", () => {
  expect(TERMS_URL).toBe("https://rootlore.app/terms");
  expect(REPORT_URL).toBe("https://rootlore.app/terms#contact");
});
