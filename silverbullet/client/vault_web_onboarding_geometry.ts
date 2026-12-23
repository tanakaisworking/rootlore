// vault-web: 初回の案内の絵の寸法。線の両端のすき間をそろえるための計算（vault_web_onboarding_art.tsx が使う）。

export type Box = { left: number; right: number; top: number; bottom: number };

/** 線と、箱の縁とのすき間 */
export const gap = 8;

/** GitHub のリポジトリの箱（中心から見た範囲） */
export const repoBox: Box = { left: 46, right: 46, top: 52, bottom: 52 };
/** 道具の絵と、その下の名前を合わせた箱 */
export const nodeBox: Box = { left: 30, right: 30, top: 22, bottom: 46 };

/** 箱の中心から、向き（ux, uy。長さ1）にのばして、箱の縁に当たるまでの長さ */
export function edgeDistance(box: Box, ux: number, uy: number): number {
  const x = ux > 0 ? box.right / ux : ux < 0 ? box.left / -ux : Infinity;
  const y = uy > 0 ? box.bottom / uy : uy < 0 ? box.top / -uy : Infinity;
  return Math.min(x, y);
}

/** 円周上に等間隔で置く（真上から時計回り） */
export function ring(
  count: number,
  cx: number,
  cy: number,
  radius: number,
): [number, number][] {
  return Array.from({ length: count }, (_, i) => {
    const a = (i / count) * Math.PI * 2;
    return [cx + radius * Math.sin(a), cy - radius * Math.cos(a)];
  });
}

/** 中心の箱から道具の箱まで。どちらの端も、箱の縁から gap だけ離す */
export function spokeEnds(
  cx: number,
  cy: number,
  px: number,
  py: number,
): [number, number, number, number] {
  const len = Math.hypot(px - cx, py - cy);
  const ux = (px - cx) / len;
  const uy = (py - cy) / len;
  const from = edgeDistance(repoBox, ux, uy) + gap;
  const to = edgeDistance(nodeBox, -ux, -uy) + gap;
  return [cx + ux * from, cy + uy * from, px - ux * to, py - uy * to];
}

export function spoke(cx: number, cy: number, px: number, py: number): string {
  const [x1, y1, x2, y2] = spokeEnds(cx, cy, px, py);
  return `M${x1.toFixed(1)} ${y1.toFixed(1)}L${x2.toFixed(1)} ${y2.toFixed(1)}`;
}
