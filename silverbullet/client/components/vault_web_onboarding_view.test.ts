import { h } from "preact";
import { render } from "preact-render-to-string";
import { expect, test } from "vitest";
import { onboardingSlides } from "../vault_web_onboarding.ts";
import { OnboardingPanel } from "./vault_web_onboarding_view.tsx";

const slides = onboardingSlides((ja) => ja);
const noop = () => {};
const panel = (index: number, connected: boolean) =>
  render(
    h(OnboardingPanel, {
      slides,
      index,
      connected,
      onSkip: noop,
      onBack: noop,
      onNext: noop,
      onConnect: noop,
      onSample: noop,
    }),
  );

test("案内は、見出しに結びついたダイアログで、絵は読み上げから外す", () => {
  const html = panel(0, false);
  expect(html).toContain('role="dialog"');
  expect(html).toContain('aria-modal="true"');
  expect(html).toContain('aria-labelledby="vw-ob-title"');
  expect(html).toContain('id="vw-ob-title"');
  expect(html).toMatch(/<svg[^>]*class="vw-ob-art"[^>]*aria-hidden="true"/);
});

test("まだつないでいない人には、最後の画面で「つなぐ」と「見本を見る」を出す", () => {
  const html = panel(2, false);
  expect(html).toContain("sb-button-primary");
  expect(html).toContain('class="sb-button vw-ob-action"');
});

test("つないである人の見直しでは、最後の画面に閉じるだけを出し、つなぐ案内を出さない", () => {
  const html = panel(2, true);
  expect(html.match(/<button/g)?.length).toBe(2); // 右上の閉じると、下の閉じる
  expect(html).not.toContain('class="sb-button vw-ob-action"');
});

test("途中の画面では、次へ（2画面目からは戻るも）を出す", () => {
  expect(panel(0, false).match(/<button/g)?.length).toBe(2); // スキップ + 次へ
  expect(panel(1, false).match(/<button/g)?.length).toBe(3); // スキップ + 戻る + 次へ
});

test("進み具合は、現在の画面を点で示す", () => {
  const html = panel(1, false);
  expect(html.match(/aria-current="step"/g)?.length).toBe(1);
  expect(html.match(/<li/g)?.length).toBe(3);
});

test("ロゴは docs/brand のもの（ライト用とダーク用）", () => {
  const html = panel(0, false);
  expect(html).toContain("rootlore-logo-horizontal.png");
  expect(html).toContain("rootlore-logo-horizontal-dark.png");
});
