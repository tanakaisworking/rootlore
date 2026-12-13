// vault-web: 左のサイドバーの2つのセクション（「ファイル一覧」と「最新」）の高さと、折りたたみ。
// この端末だけの見た目なので localStorage に残す（vault には書かない）。
// 画面は components/vault_web_sidebar_sections.tsx

export type SectionLayout = {
  /** 「最新」の高さ。2つのセクションを合わせた高さに対する割合 */
  recentRatio: number;
  filesCollapsed: boolean;
  recentCollapsed: boolean;
};

export const layoutKey = "vw-sidebar-sections";
export const MIN_RATIO = 0.15;
export const MAX_RATIO = 0.85;
/** キーボードの矢印1回で動かす量 */
export const KEY_STEP = 0.05;

export const defaultLayout: SectionLayout = {
  recentRatio: 0.4,
  filesCollapsed: false,
  recentCollapsed: false,
};

export function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return defaultLayout.recentRatio;
  return Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio));
}

export function readLayout(store: Pick<Storage, "getItem"> | undefined): SectionLayout {
  try {
    const saved = JSON.parse(store?.getItem(layoutKey) ?? "null") as Partial<SectionLayout> | null;
    if (!saved || typeof saved !== "object") return defaultLayout;
    return {
      recentRatio: typeof saved.recentRatio === "number" ? clampRatio(saved.recentRatio) : defaultLayout.recentRatio,
      filesCollapsed: saved.filesCollapsed === true,
      recentCollapsed: saved.recentCollapsed === true,
    };
  } catch {
    return defaultLayout;
  }
}

export function writeLayout(store: Pick<Storage, "setItem"> | undefined, layout: SectionLayout): void {
  try {
    store?.setItem(layoutKey, JSON.stringify(layout));
  } catch {
    // 残せなくても、開いている間は効かせる
  }
}

/** 境目をつかんだ位置から「最新」の割合を出す（top・height は2つのセクションを合わせた範囲） */
export function ratioFromPointer(pointerY: number, top: number, height: number): number {
  if (height <= 0) return defaultLayout.recentRatio;
  return clampRatio((top + height - pointerY) / height);
}

/**
 * 境目でのキー操作。上の矢印で境目が上へ動き、「最新」が広がる。
 * Home・End は端まで。関係ないキーは undefined
 */
export function ratioFromKey(key: string, ratio: number): number | undefined {
  switch (key) {
    case "ArrowUp":
      return clampRatio(ratio + KEY_STEP);
    case "ArrowDown":
      return clampRatio(ratio - KEY_STEP);
    case "Home":
      return MAX_RATIO;
    case "End":
      return MIN_RATIO;
    default:
      return undefined;
  }
}
