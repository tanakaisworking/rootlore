// vault-web: ホームの知識マップの点と線を作る。線は、ノートどうしのリンクと、フォルダの枝の2種類。
// 元の索引（page と relation）を使う。場所は vault_web_knowledge_map_layout.ts、
// 描くのは components/vault_web_knowledge_map_view.tsx（force-graph）。

import { namedFolders } from "./vault_web_folder_legend.ts";
import { type Growth, growthFolders } from "./vault_web_growth.ts";

export type MapPage = { name?: string; tag?: string; tags?: string[]; size?: number };

export type MapRelation = {
  page?: string;
  to?: string;
  toTag?: string;
  kind?: string;
};

export type MapNode = {
  id: string;
  label: string;
  /** つながり（リンク）の数 */
  degree: number;
  /** 入っているフォルダのパス。"" はフォルダの外 */
  folder: string;
  bytes: number;
};
export type MapLink = { source: string; target: string };

/** 両方: フォルダの島とリンク。folders: 同じ島とフォルダの枝。links: リンクだけの配置 */
export const mapModes = ["both", "folders", "links"] as const;
export type MapMode = (typeof mapModes)[number];

const modeKey = "vw-knowledge-map-mode";

/** 最後に選んだモード。この端末だけに残す（vault には書かない） */
export function readMapMode(store: Pick<Storage, "getItem"> | undefined): MapMode {
  try {
    const saved = store?.getItem(modeKey);
    return mapModes.find((mode) => mode === saved) ?? "both";
  } catch {
    return "both";
  }
}

export function writeMapMode(store: Pick<Storage, "setItem"> | undefined, mode: MapMode): void {
  try {
    store?.setItem(modeKey, mode);
  } catch {
    // 残せなくても、開いている間は効かせる
  }
}

export const parentFolder = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
export const topFolder = (folder: string) => folder.split("/")[0]!;
/** フォルダの点の id。同じ名前のノートと重ならないよう、末尾に / を付ける */
export const folderId = (folder: string) => `${folder}/`;
/** 一時置き場（名前が tmp のフォルダ）の中か。薄く出す */
export const isTmp = (folder: string) => folder.split("/").includes("tmp");

/** 色を分けるフォルダ。「成長の記録」が出ていれば同じ順、まだなら索引のノートの量から同じ決め方で選ぶ */
export function mapFolderColors(nodes: MapNode[], growth: Growth | null | undefined): string[] {
  if (growth && growth.series.length > 0) return growthFolders(growth);
  const bytes = new Map<string, number>();
  for (const n of nodes) {
    const top = topFolder(n.folder);
    bytes.set(top, (bytes.get(top) ?? 0) + n.bytes);
  }
  return namedFolders(bytes);
}

/** ノートの入っているフォルダと、その親をすべて */
export function mapFolders(nodes: MapNode[]): string[] {
  const folders = new Set<string>();
  for (const { folder } of nodes) {
    for (let f = folder; f && !folders.has(f); f = parentFolder(f)) folders.add(f);
  }
  return [...folders];
}

/** 親フォルダから子フォルダへ、フォルダから直下のノートへの枝 */
export function folderBranches(nodes: MapNode[]): MapLink[] {
  const branches: MapLink[] = [];
  for (const f of mapFolders(nodes)) {
    const parent = parentFolder(f);
    if (parent) branches.push({ source: folderId(parent), target: folderId(f) });
  }
  for (const n of nodes) {
    if (n.folder) branches.push({ source: folderId(n.folder), target: n.id });
  }
  return branches;
}

export const baseRadius = (degree: number) => Math.sqrt(1 + degree) * 3;

/** 全体表示でも点を画面上の半径1.5px以上に保つ。Safariでのサブピクセルの消失を防ぐ。 */
export function knowledgeMapNodeRadius(degree: number, scale: number): number {
  return Math.max(baseRadius(degree), (degree > 0 ? 2.5 : 1.5) / scale);
}

function isHidden(page: MapPage, name: string): boolean {
  // 同梱のページ（Library/）、テンプレートなどの meta のページは、ノートではないので出さない
  if (name.startsWith("Library/")) return true;
  return (page.tags ?? []).some(
    (tag) => tag === "template" || tag === "meta" || tag.startsWith("meta/"),
  );
}

const baseName = (name: string) => name.slice(name.lastIndexOf("/") + 1);

export function buildKnowledgeMap(
  pages: MapPage[],
  relations: MapRelation[],
): { nodes: MapNode[]; links: MapLink[] } {
  const names = new Map<string, number>();
  for (const p of pages) {
    const name = p.name;
    if (name && !isHidden(p, name)) names.set(name, p.size ?? 0);
  }
  // Obsidian の [[名前]] はフォルダを省けるので、名前が1つのノートにだけ当たるなら、それにつなぐ
  const byBase = new Map<string, string | null>();
  for (const name of names.keys()) {
    const base = baseName(name);
    byBase.set(base, byBase.has(base) ? null : name);
  }
  const resolve = (to: string): string | undefined => {
    const name = to.split(/[@#$]/)[0]!;
    if (names.has(name)) return name;
    return byBase.get(name) ?? undefined;
  };

  const degree = new Map<string, number>();
  const seen = new Set<string>();
  const links: MapLink[] = [];
  for (const r of relations) {
    if (r.kind === "co-mention" || r.toTag !== "page" || !r.page || !r.to) {
      continue;
    }
    const source = r.page;
    const target = resolve(r.to);
    if (!names.has(source) || !target || target === source) continue;
    // 向きは見ない（A→B と B→A は1本）
    const key = source < target ? `${source}\n${target}` : `${target}\n${source}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ source, target });
    degree.set(source, (degree.get(source) ?? 0) + 1);
    degree.set(target, (degree.get(target) ?? 0) + 1);
  }

  const nodes = [...names].map(([id, bytes]) => ({
    id,
    label: baseName(id),
    degree: degree.get(id) ?? 0,
    folder: parentFolder(id),
    bytes,
  }));
  return { nodes, links };
}
