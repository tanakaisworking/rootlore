// vault-web: 知識マップの「両方」「フォルダ」の配置。フォルダを円（島）にし、親の島の中に子の島を入れる。
// フォルダの入れ子だけから1回で決まるので、力学の計算（force-graph の d3-force）は動かさない。
// 同じノートなら必ず同じ場所になり、2つのモードを切り替えても点は動かない。

import { baseRadius, folderId, type MapNode, parentFolder } from "./vault_web_knowledge_map.ts";

export type Point = { x: number; y: number };
type Circle = Point & { r: number };

export type Island = Circle & {
  /** フォルダのパス。"" はフォルダの外のノート */
  folder: string;
  /** いちばん上のフォルダが1 */
  depth: number;
};

export type IslandLayout = {
  /** ノートと、フォルダの点（folderId）の場所 */
  positions: Map<string, Point>;
  /** 外側の島が先 */
  islands: Island[];
};

const FOLDER_DOT = 9;
const NOTE_GAP = 3;
const ISLAND_GAP = 8;
const TOP_GAP = 22;
/** ぴったり詰めて並べる数の上限。これより多いノートは、その外側に渦の形で並べる */
const PACKED = 60;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
/** 置いた円のまわりで、次の円を試す向き */
const DIRECTIONS = Array.from({ length: 24 }, (_, i) => {
  const angle = (i / 24) * Math.PI * 2;
  return [Math.cos(angle), Math.sin(angle)] as const;
});

/**
 * 円を順に、重ならない範囲でできるだけ中心の近くへ置く（最初の円が中心）。
 * stretch が1より大きいと、横に長く並べる
 */
export function packCircles(radii: number[], gap: number, stretch = 1): Circle[] {
  const placed: Circle[] = [];
  // 置いた円ごとに、それぞれの向きがふさがっていたときの半径。同じくらいの円では試し直さない
  // （数百のフォルダが並ぶとき、同じ場所を何度も調べて画面が止まるのを防ぐ）
  const blockedAt: number[][] = [];
  for (const r of radii) {
    let best: Circle = { x: 0, y: 0, r };
    let bestDistance = placed.length === 0 ? 0 : Infinity;
    placed.forEach((p, i) => {
      const reach = p.r + r + gap;
      DIRECTIONS.forEach(([cos, sin], d) => {
        if (r > blockedAt[i]![d]! * 0.9) return;
        const x = p.x + cos * reach;
        const y = p.y + sin * reach;
        const distance = (x / stretch) ** 2 + (y * stretch) ** 2;
        if (distance >= bestDistance) return;
        const blocked = placed.some((q) => {
          const apart = q.r + r + gap - 1e-6;
          return (q.x - x) ** 2 + (q.y - y) ** 2 < apart * apart;
        });
        if (blocked) {
          blockedAt[i]![d] = r;
          return;
        }
        best = { x, y, r };
        bestDistance = distance;
      });
    });
    placed.push(best);
    blockedAt.push(DIRECTIONS.map(() => Infinity));
  }
  return placed;
}

/** フォルダの点を中心に、直下のノートを、つながりの多い順に内側から並べる */
function packNotes(radii: number[]): Circle[] {
  const circles = packCircles(radii.slice(0, PACKED), NOTE_GAP);
  let area = Math.max(0, ...circles.map((c) => Math.hypot(c.x, c.y) + c.r + NOTE_GAP)) ** 2;
  for (let i = PACKED; i < radii.length; i++) {
    const r = radii[i]!;
    const cell = (1.2 * (r + NOTE_GAP / 2)) ** 2;
    const distance = Math.sqrt(area + cell / 2) + r;
    area += cell;
    const angle = i * GOLDEN_ANGLE;
    circles.push({ x: Math.cos(angle) * distance, y: Math.sin(angle) * distance, r });
  }
  return circles;
}

/** すべての円を囲む、ほぼ最小の円。いちばん遠い円のほうへ、少しずつ中心を寄せて求める */
function enclose(circles: Circle[]): Circle {
  const outer = { x: 0, y: 0, r: 0 };
  for (let step = 1; step <= 200; step++) {
    let far = circles[0]!;
    let reach = -1;
    for (const c of circles) {
      const d = Math.hypot(c.x - outer.x, c.y - outer.y) + c.r;
      if (d > reach) [far, reach] = [c, d];
    }
    outer.x += (far.x - outer.x) / (step + 1);
    outer.y += (far.y - outer.y) / (step + 1);
  }
  outer.r = Math.max(...circles.map((c) => Math.hypot(c.x - outer.x, c.y - outer.y) + c.r));
  return outer;
}

/** aspect は描く場所の横÷縦。横長なら、いちばん上のフォルダを横に広げて並べる */
export function islandLayout(notes: MapNode[], aspect = 1): IslandLayout {
  const notesIn = new Map<string, MapNode[]>();
  const childrenOf = new Map<string, string[]>();
  const known = new Set<string>([""]);
  for (const note of notes) {
    const list = notesIn.get(note.folder);
    if (list) list.push(note);
    else notesIn.set(note.folder, [note]);
    for (let f = note.folder; !known.has(f); f = parentFolder(f)) {
      known.add(f);
      const parent = parentFolder(f);
      childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), f]);
    }
  }

  const positions = new Map<string, Point>();
  const islands: Island[] = [];
  /** 中心を (0, 0) とした大きさを返し、place で本当の場所に置く */
  type Block = { r: number; place: (x: number, y: number) => void };

  const notesBlock = (folder: string): Block => {
    const items = [...(notesIn.get(folder) ?? [])].sort(
      (a, b) => b.degree - a.degree || (a.id < b.id ? -1 : 1),
    );
    const ids = items.map((n) => n.id);
    const radii = items.map((n) => baseRadius(n.degree));
    if (folder) {
      ids.unshift(folderId(folder));
      radii.unshift(FOLDER_DOT);
    }
    const circles = packNotes(radii);
    return {
      r: Math.max(0, ...circles.map((c) => Math.hypot(c.x, c.y) + c.r)),
      place: (x, y) => circles.forEach((c, i) => positions.set(ids[i]!, { x: x + c.x, y: y + c.y })),
    };
  };

  const pack = (blocks: Block[], gap: number, stretch = 1): Block => {
    const sorted = [...blocks].sort((a, b) => b.r - a.r);
    const circles = packCircles(sorted.map((b) => b.r), gap, stretch);
    const outer = enclose(circles);
    return {
      r: outer.r,
      place: (x, y) =>
        circles.forEach((c, i) => sorted[i]!.place(x + c.x - outer.x, y + c.y - outer.y)),
    };
  };

  const island = (folder: string, depth: number, content: Block): Block => {
    const r = content.r + ISLAND_GAP;
    return {
      r,
      place: (x, y) => {
        islands.push({ folder, depth, x, y, r });
        content.place(x, y);
      },
    };
  };

  const folderBlock = (folder: string, depth: number): Block => {
    const children = (childrenOf.get(folder) ?? []).sort();
    return island(
      folder,
      depth,
      pack([notesBlock(folder), ...children.map((c) => folderBlock(c, depth + 1))], ISLAND_GAP),
    );
  };

  const top = (childrenOf.get("") ?? []).sort().map((f) => folderBlock(f, 1));
  if (notesIn.has("")) top.push(island("", 1, notesBlock("")));
  pack(top, TOP_GAP, Math.min(1.5, Math.max(0.75, Math.sqrt(aspect)))).place(0, 0);
  islands.sort((a, b) => a.depth - b.depth);
  return { positions, islands };
}
