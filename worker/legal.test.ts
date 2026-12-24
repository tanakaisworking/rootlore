import { expect, test } from "vitest";
import { legalLinks } from "./legal";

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
