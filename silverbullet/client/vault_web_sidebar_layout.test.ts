import { expect, test } from "vitest";
import {
  clampRatio,
  defaultLayout,
  layoutKey,
  MAX_RATIO,
  MIN_RATIO,
  ratioFromKey,
  ratioFromPointer,
  readLayout,
  writeLayout,
} from "./vault_web_sidebar_layout.ts";

test("保存した高さと折りたたみを読み戻す。範囲の外は端に寄せる", () => {
  const data = new Map<string, string>();
  const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  writeLayout(store, { recentRatio: 0.3, filesCollapsed: true, recentCollapsed: false });
  expect(data.has(layoutKey)).toBe(true);
  expect(readLayout(store)).toEqual({ recentRatio: 0.3, filesCollapsed: true, recentCollapsed: false });

  data.set(layoutKey, JSON.stringify({ recentRatio: 2 }));
  expect(readLayout(store).recentRatio).toBe(MAX_RATIO);
});

test("残っていない・壊れているときは既定の配置", () => {
  expect(readLayout({ getItem: () => null })).toEqual(defaultLayout);
  expect(readLayout({ getItem: () => "{" })).toEqual(defaultLayout);
  expect(readLayout(undefined)).toEqual(defaultLayout);
  expect(clampRatio(Number.NaN)).toBe(defaultLayout.recentRatio);
});

test("ドラッグした位置から、下のセクション（最新）の割合を出す", () => {
  // 100px から 500px の範囲で、400px の位置 → 下の 100px が最新
  expect(ratioFromPointer(400, 100, 400)).toBeCloseTo(0.25);
  expect(ratioFromPointer(90, 100, 400)).toBe(MAX_RATIO);
  expect(ratioFromPointer(600, 100, 400)).toBe(MIN_RATIO);
});

test("矢印キーで境目を動かす。上で最新が広がり、Home・End で端まで", () => {
  expect(ratioFromKey("ArrowUp", 0.4)).toBeCloseTo(0.45);
  expect(ratioFromKey("ArrowDown", 0.4)).toBeCloseTo(0.35);
  expect(ratioFromKey("ArrowDown", MIN_RATIO)).toBe(MIN_RATIO);
  expect(ratioFromKey("Home", 0.4)).toBe(MAX_RATIO);
  expect(ratioFromKey("End", 0.4)).toBe(MIN_RATIO);
  expect(ratioFromKey("a", 0.4)).toBeUndefined();
});
