import { expect, test } from "vitest";
import {
  edgeDistance,
  gap,
  nodeBox,
  repoBox,
  ring,
  spokeEnds,
} from "./vault_web_onboarding_geometry.ts";

test("7本の線は、中央の箱とまわりの箱のどちらの縁からも、同じ長さだけ離れる", () => {
  const cx = 195;
  const cy = 172;
  for (const [px, py] of ring(7, cx, cy, 140)) {
    const [x1, y1, x2, y2] = spokeEnds(cx, cy, px, py);
    const len = Math.hypot(px - cx, py - cy);
    const ux = (px - cx) / len;
    const uy = (py - cy) / len;
    // 線の始まりは、中央の箱の縁から gap
    expect(
      Math.hypot(x1 - cx, y1 - cy) - edgeDistance(repoBox, ux, uy),
    ).toBeCloseTo(gap, 5);
    // 線の終わりは、道具の箱の縁から gap
    expect(
      Math.hypot(px - x2, py - y2) - edgeDistance(nodeBox, -ux, -uy),
    ).toBeCloseTo(gap, 5);
    // 向きは中心から道具へ。引いた線が逆向きにならない
    expect((x2 - x1) * ux + (y2 - y1) * uy).toBeGreaterThan(10);
  }
});

test("円周に等間隔で置き、真上から始める", () => {
  const points = ring(4, 0, 0, 10);
  expect(points[0]![0]).toBeCloseTo(0);
  expect(points[0]![1]).toBeCloseTo(-10);
  expect(points[1]![0]).toBeCloseTo(10);
});
