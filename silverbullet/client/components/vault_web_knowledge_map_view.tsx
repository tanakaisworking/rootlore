// vault-web: ホームの知識マップの画面（force-graph で描く）。点と線は vault_web_knowledge_map.ts、
// 「両方」「フォルダ」の場所は vault_web_knowledge_map_layout.ts。「リンク」だけ force-graph の力学で並べる。
import { useEffect, useRef, useState } from "preact/hooks";
import { encodePageURI, type Path } from "@silverbulletmd/silverbullet/lib/ref";
import { SegmentedControl } from "../../plug-api/ui/segmented_control.tsx";
import type { Client } from "../client.ts";
import { folderColor, folderName, notesCount } from "../vault_web_folder_legend.ts";
import type { Growth } from "../vault_web_growth.ts";
import { t } from "../vault_web_i18n.ts";
import {
  baseRadius,
  buildKnowledgeMap,
  folderBranches,
  folderId,
  isTmp,
  knowledgeMapNodeRadius,
  type MapLink,
  mapFolderColors,
  mapFolders,
  type MapMode,
  mapModes,
  type MapNode,
  type MapPage,
  type MapRelation,
  readMapMode,
  topFolder,
  writeMapMode,
} from "../vault_web_knowledge_map.ts";
import { islandLayout, type Point } from "../vault_web_knowledge_map_layout.ts";

const MAP_HEIGHT = 420;
/** 常に名前を出す、つながりの多いノートの数 */
const LABELED = 20;
const MOVE_MS = 600;
/** ノートが数件だけのとき、点が大きくなりすぎないようにする */
const MAX_FIT_SCALE = 2;
/** tmp のフォルダの薄さ */
const TMP_ALPHA = 0.3;

const modeLabels: Record<MapMode, string> = {
  both: t("両方", "Both"),
  folders: t("フォルダ", "Folders"),
  links: t("リンク", "Links"),
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined; // 保存を止めているブラウザ
  }
}

/** 描いている点。force-graph が x と y を書き換える */
type Dot = { id: string; folder: string; note?: MapNode; x?: number; y?: number };
type PlacedDot = Dot & Point;
/** source と target は force-graph が id から点に置き換える（最初の1コマはまだ id）。色はフォルダから決める */
type DrawnLink = MapLink & { ends: [string, string]; from: string; to: string };

type MapController = {
  show: (mode: MapMode) => void;
  recolor: (named: string[]) => void;
  /** refit: 全体が収まるように合わせ直す。しなければ、近づいて見ていた所のまま */
  resize: (refit: boolean) => void;
  destroy: () => void;
};

function createMap(
  ForceGraph: () => (element: HTMLElement) => any,
  el: HTMLElement,
  data: { nodes: MapNode[]; links: MapLink[] },
  options: {
    mode: MapMode;
    named: string[];
    size: () => { width: number; height: number };
    open: (path: string) => void;
  },
): MapController {
  const style = getComputedStyle(el);
  const cssColor = (name: string, fallback: string) =>
    style.getPropertyValue(name).trim() || fallback;
  const text = cssColor("--root-color", "#222");
  const background = cssColor("--root-background-color", "#fff");
  const strongLine = cssColor("--subtle-color", "#777");
  const linkLine = cssColor("--meta-subtle-color", "#ababab");
  const weakLine = cssColor("--ui-surface-border-color", "#ddd");
  const reducedMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  let { mode, named } = options;
  const { width, height } = options.size();
  const layout = islandLayout(data.nodes, width / height);
  const colorOf = (folder: string) => folderColor(named, topFolder(folder));

  const notes: Dot[] = data.nodes.map((note) => ({ id: note.id, folder: note.folder, note }));
  const folders: Dot[] = mapFolders(data.nodes).map((folder) => ({
    id: folderId(folder),
    folder,
    ...layout.positions.get(folderId(folder)),
  }));
  const noteCount = new Map<string, number>();
  for (const { folder } of data.nodes) {
    noteCount.set(folder, (noteCount.get(folder) ?? 0) + 1);
  }
  const labeled = [...notes]
    .filter((d) => d.note!.degree > 0)
    .sort((a, b) => b.note!.degree - a.note!.degree)
    .slice(0, LABELED);
  const labeledIds = new Set(labeled.map((d) => d.id));

  const radiusOf = (dot: Dot, scale: number) => {
    if (!dot.note) return Math.max(7, 4.5 / scale);
    const radius = knowledgeMapNodeRadius(dot.note.degree, scale);
    // 島の中は隣との間が決まっているので、数千件のときに点がくっついて見えない大きさで止める
    if (mode === "links") return radius;
    return Math.max(Math.min(radius, baseRadius(dot.note.degree) + 1), 0.8 / scale);
  };

  /** 点の形。ノートは丸、フォルダは四角（色が分からなくても見分けられるように） */
  const trace = (dot: PlacedDot, r: number, ctx: CanvasRenderingContext2D) => {
    ctx.beginPath();
    if (dot.note) ctx.arc(dot.x, dot.y, r, 0, Math.PI * 2);
    else ctx.rect(dot.x - r, dot.y - r, r * 2, r * 2);
  };

  const folderOf = new Map([...notes, ...folders].map((dot) => [dot.id, dot.folder]));
  const drawnLinks = (links: MapLink[]): DrawnLink[] =>
    links.map((l) => ({
      ...l,
      ends: [l.source, l.target],
      from: folderOf.get(l.source)!,
      to: folderOf.get(l.target)!,
    }));
  // 「両方」の線は背景。島・点・名前が先に目に入るよう細く薄くし、本数が増えるほどさらに弱める
  // （面のように塗りつぶさないため）。狭い画面では線の間も詰まるので、幅に合わせて細くする。
  // フォルダの中の線は、またぐ線の半分の濃さ
  const crossing = drawnLinks(data.links).filter((l) => l.from !== l.to).length;
  const thin = Math.min(1, Math.sqrt(150 / Math.max(1, crossing)));
  const backgroundWidth = Math.max(0.15, 0.8 * thin * Math.min(1, width / 600));
  const crossingOpacity = Math.max(22, 45 * thin);
  const faded = (percent: number) =>
    `color-mix(in srgb, ${strongLine} ${percent.toFixed()}%, transparent)`;
  const crossingLine = faded(crossingOpacity);
  const innerLine = faded(crossingOpacity / 2);
  /** 「両方」でカーソルを合わせている点。そのリンクだけを濃く出す */
  let hovered: string | undefined;
  const isHovered = ({ ends }: DrawnLink) =>
    mode === "both" && hovered !== undefined && ends.includes(hovered);
  const linkColor = (link: DrawnLink) => {
    const { from, to } = link;
    if (mode === "folders") return `${colorOf(to)}${isTmp(to) ? "33" : "99"}`;
    if (mode === "links") return isTmp(from) || isTmp(to) ? weakLine : linkLine;
    if (isHovered(link)) return strongLine;
    return from === to || isTmp(from) || isTmp(to) ? innerLine : crossingLine;
  };
  const linkWidth = (link: DrawnLink) =>
    mode !== "both" || isHovered(link) ? 1.2 : backgroundWidth;

  /** 島の濃さ（0〜1）。「リンク」では消す */
  let islandAlpha = 0;
  const drawIslands = (ctx: CanvasRenderingContext2D, scale: number) => {
    if (islandAlpha === 0) return;
    for (const island of layout.islands) {
      ctx.globalAlpha = islandAlpha * (isTmp(island.folder) ? TMP_ALPHA : 1);
      const color = colorOf(island.folder);
      ctx.beginPath();
      ctx.arc(island.x, island.y, island.r, 0, Math.PI * 2);
      ctx.fillStyle = `${color}14`;
      ctx.fill();
      ctx.strokeStyle = `${color}${island.depth === 1 ? "aa" : "55"}`;
      ctx.lineWidth = 1 / scale;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  };

  /** 名前は、大きい島、つながりの多いノート、近づいて見えてきた点の順に、重ならないものだけ出す */
  const drawLabels = (ctx: CanvasRenderingContext2D, scale: number) => {
    const taken: [number, number, number, number][] = [];
    const topLeft = graph.screen2GraphCoords(0, 0) as Point;
    const size = options.size();
    const label = (name: string, x: number, y: number, px: number, faint: boolean, bold = false) => {
      const sx = (x - topLeft.x) * scale;
      const sy = (y - topLeft.y) * scale;
      if (sx < 0 || sy < -px || sx > size.width || sy > size.height) return;
      ctx.font = `${bold ? "700 " : ""}${px / scale}px ${style.fontFamily}`;
      const half = (ctx.measureText(name).width * scale) / 2 + 2;
      const box: [number, number, number, number] = [sx - half, sy, sx + half, sy + px + 2];
      if (taken.some((b) => box[0] < b[2] && b[0] < box[2] && box[1] < b[3] && b[1] < box[3])) return;
      taken.push(box);
      ctx.globalAlpha = faint ? 0.55 : 1;
      ctx.strokeStyle = background;
      ctx.lineWidth = 3 / scale;
      ctx.strokeText(name, x, y);
      ctx.fillStyle = text;
      ctx.fillText(name, x, y);
      ctx.globalAlpha = 1;
    };
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.lineJoin = "round";
    if (mode !== "links") {
      for (const { folder, depth, x, y, r } of layout.islands) {
        // 小さく見えている子の島の名前は、近づいたときに出す
        if (depth > 1 && r * scale < 18) continue;
        const name = folderName(folder.slice(folder.lastIndexOf("/") + 1));
        label(name, x, y - r - 7 / scale, depth === 1 ? 13 : 11, isTmp(folder), depth === 1);
      }
    }
    const noteLabel = (dot: Dot) => {
      const { x, y } = dot as PlacedDot;
      if (x === undefined) return;
      label(dot.note!.label, x, y + radiusOf(dot, scale) + 2 / scale, 11, isTmp(dot.folder));
    };
    if (mode !== "folders") labeled.forEach(noteLabel);
    if (scale >= 2.5) {
      for (const dot of notes) {
        if (mode === "folders" || !labeledIds.has(dot.id)) noteLabel(dot);
      }
    }
  };

  const tooltip = (dot: Dot) => {
    const line = (value: string) => `<div>${escapeHtml(value)}</div>`;
    const folder = t(`フォルダ: ${folderName(dot.folder)}`, `Folder: ${folderName(dot.folder)}`);
    return dot.note
      ? line(dot.note.label) + line(folder)
      : line(folder) + line(t(
        `直下のノート ${notesCount(noteCount.get(dot.folder) ?? 0)}`,
        `${notesCount(noteCount.get(dot.folder) ?? 0)} directly inside`,
      ));
  };

  el.replaceChildren();
  const graph = ForceGraph()(el)
    .width(width)
    .height(height)
    .backgroundColor("rgba(0,0,0,0)")
    .nodeId("id")
    .nodeRelSize(3)
    .nodeVal((dot: Dot) => 1 + (dot.note?.degree ?? 0))
    .nodeLabel(tooltip)
    .linkColor(linkColor)
    .linkWidth(linkWidth)
    .onNodeClick((dot: Dot) => options.open(dot.note ? dot.id : dot.folder))
    .onNodeHover((dot: Dot | null) => {
      hovered = dot?.id;
      if (mode === "both") graph.linkColor(linkColor); // 描き直させる
    })
    .nodeCanvasObjectMode(() => "replace")
    .nodeCanvasObject((dot: PlacedDot, ctx: CanvasRenderingContext2D, scale: number) => {
      ctx.globalAlpha = isTmp(dot.folder) ? TMP_ALPHA : 1;
      trace(dot, radiusOf(dot, scale), ctx);
      ctx.fillStyle = colorOf(dot.folder);
      ctx.fill();
      if (!dot.note) {
        ctx.strokeStyle = text;
        ctx.lineWidth = 1.5 / scale;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    })
    .nodePointerAreaPaint((dot: PlacedDot, hitColor: string, ctx: CanvasRenderingContext2D, scale: number) => {
      trace(dot, radiusOf(dot, scale) + 1 / scale, ctx);
      ctx.fillStyle = hitColor;
      ctx.fill();
    })
    .onRenderFramePre(drawIslands)
    .onRenderFramePost(drawLabels);

  /** 全体が収まる位置と倍率 */
  const fitView = (circles: (Point & { r: number })[]) => {
    const size = options.size();
    const left = Math.min(...circles.map((c) => c.x - c.r));
    const right = Math.max(...circles.map((c) => c.x + c.r));
    const top = Math.min(...circles.map((c) => c.y - c.r));
    const bottom = Math.max(...circles.map((c) => c.y + c.r));
    return {
      x: (left + right) / 2,
      y: (top + bottom) / 2,
      k: Math.min(
        MAX_FIT_SCALE,
        Math.max(1, size.width - 48) / (right - left),
        Math.max(1, size.height - 48) / (bottom - top),
      ),
    };
  };
  const noteCircles = (at: (dot: Dot) => Point) =>
    notes.map((dot) => ({ ...at(dot), r: radiusOf(dot, 1) }));
  const current = (dot: Dot) => ({ x: dot.x ?? 0, y: dot.y ?? 0 });

  let frame = 0;
  /** 点と見えている範囲を、いまの場所から行き先まで一緒に動かす（切り替えで点を見失わないように） */
  const moveTo = (
    target: ((dot: Dot) => Point) | undefined,
    view: { x: number; y: number; k: number },
    toAlpha: number,
    animate: boolean,
    done?: () => void,
  ) => {
    cancelAnimationFrame(frame);
    const from = notes.map(current);
    const fromCenter = graph.centerAt() as Point;
    const fromZoom = graph.zoom() as number;
    const fromAlpha = islandAlpha;
    const startedAt = performance.now();
    const step = () => {
      const p = animate ? Math.min(1, (performance.now() - startedAt) / MOVE_MS) : 1;
      const e = p < 0.5 ? 4 * p ** 3 : 1 - (2 - 2 * p) ** 3 / 2;
      const mix = (a: number, b: number) => a + (b - a) * e;
      if (target) {
        notes.forEach((dot, i) => {
          const to = target(dot);
          dot.x = mix(from[i]!.x, to.x);
          dot.y = mix(from[i]!.y, to.y);
        });
      }
      islandAlpha = mix(fromAlpha, toAlpha);
      graph.zoom(fromZoom * (view.k / fromZoom) ** e);
      graph.centerAt(mix(fromCenter.x, view.x), mix(fromCenter.y, view.y));
      if (p < 1) frame = requestAnimationFrame(step);
      else done?.();
    };
    step();
  };

  /** 「リンク」の、並べ終わった場所。2回目からは計算し直さない */
  let linkPositions: Map<string, Point> | undefined;
  /** 「リンク」の力学が動いているか。決まった場所へ動かしている途中の位置は、覚えない */
  let simulating = false;
  const islandPosition = (dot: Dot) => layout.positions.get(dot.id)!;
  const targetView = () => {
    if (mode !== "links") return fitView(layout.islands);
    return fitView(noteCircles((dot) => linkPositions?.get(dot.id) ?? current(dot)));
  };

  // 初めて並べているあいだは、広がっていく点が枠の外へ出ないように、見える範囲を追いかける
  graph.onEngineTick(() => {
    if (mode !== "links" || linkPositions) return;
    const view = targetView();
    const center = graph.centerAt() as Point;
    graph.zoom(graph.zoom() * (view.k / graph.zoom()) ** 0.15);
    graph.centerAt(center.x + (view.x - center.x) * 0.15, center.y + (view.y - center.y) * 0.15);
  });
  graph.onEngineStop(() => {
    if (!simulating) return;
    const first = !linkPositions;
    // 点をつかんで動かしたあとも、その場所を覚える
    linkPositions = new Map(notes.map((dot) => [dot.id, current(dot)]));
    if (first) moveTo(undefined, targetView(), 0, !reducedMotion);
  });

  /** いまのモードの決まった場所へ点を動かし、全体を収める */
  const settle = (animate: boolean) => {
    const target = mode === "links" ? (dot: Dot) => linkPositions!.get(dot.id)! : islandPosition;
    moveTo(target, targetView(), mode === "links" ? 0 : 1, animate, () => {
      // 「リンク」では、点を動かすとまわりの点もついてくる（これまでと同じ）
      if (mode !== "links") return;
      simulating = true;
      graph.cooldownTicks(150);
    });
  };

  const show = (next: MapMode, first = false) => {
    mode = next;
    const animate = !first && !reducedMotion;
    const simulate = mode === "links" && !linkPositions;
    simulating = simulate;
    // 島では点を決めた場所に置くので、力学の計算もドラッグも止める
    graph
      .enableNodeDrag(mode === "links")
      .warmupTicks(simulate && reducedMotion ? 150 : 0)
      .cooldownTicks(simulate && !reducedMotion ? 150 : 0)
      .graphData({
        nodes: mode === "folders" ? [...notes, ...folders] : notes,
        links: drawnLinks(mode === "folders" ? folderBranches(data.nodes) : data.links),
      });
    if (simulate) {
      cancelAnimationFrame(frame);
      islandAlpha = 0;
      return;
    }
    settle(animate);
  };
  show(mode, true);

  return {
    show,
    recolor: (next) => {
      named = next;
      graph.linkColor(linkColor); // 描き直させる
    },
    resize: (refit) => {
      const size = options.size();
      graph.width(size.width).height(size.height);
      if (mode === "links" && !linkPositions) return; // 並べ終わったときに合わせる
      if (refit) settle(false);
    },
    destroy: () => {
      cancelAnimationFrame(frame);
      graph._destructor?.();
    },
  };
}

/** 描く前に、画面を1度描き終えるまで待つ。手が空くのを待てない WebKit では、次の描画のあとに続ける */
function afterFirstPaint(): Promise<void> {
  return new Promise((resolve) => {
    const idle = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void })
      .requestIdleCallback;
    requestAnimationFrame(() => {
      if (idle) idle(() => resolve(), { timeout: 1000 });
      else setTimeout(resolve, 50);
    });
  });
}

/**
 * 索引から読んだページと関係。ホームを開き直しても、索引が変わっていない（version が同じ）あいだは
 * 読み直さない（ノートが多いと、読むのに時間がかかる）
 */
let indexRowsCache:
  | { version: number; at: number; rows: Promise<[MapPage[], MapRelation[]]> }
  | undefined;
/** version が変わらなくても、索引が追いついたり作り直されたりするので、これだけ経ったら読み直す */
const INDEX_ROWS_TTL_MS = 30_000;

function indexRows(client: Client, version: number): Promise<[MapPage[], MapRelation[]]> {
  if (indexRowsCache?.version !== version || Date.now() - indexRowsCache.at > INDEX_ROWS_TTL_MS) {
    const rows = Promise.all([
      client.queryLuaObjects<MapPage>("page", {}),
      client.queryLuaObjects<MapRelation>("relation", {}),
    ]);
    indexRowsCache = { version, at: Date.now(), rows };
    // 読めなかったときは残さない（次に開いたとき読み直す）
    rows.catch(() => {
      if (indexRowsCache?.rows === rows) indexRowsCache = undefined;
    });
  }
  return indexRowsCache.rows;
}

type MapState =
  | { kind: "loading" }
  | { kind: "indexing" }
  | { kind: "empty" }
  | { kind: "error" }
  | { kind: "ready"; nodes: MapNode[]; links: number };

export function KnowledgeMap({
  client,
  version,
  growth,
  full,
  onClose,
}: {
  client: Client;
  version: number;
  /** 「成長の記録」が読めていれば、フォルダの色をそれに合わせる */
  growth: Growth | null | undefined;
  /** 画面いっぱいに広げているか */
  full: boolean;
  onClose: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapController | null>(null);
  const fullRef = useRef(full);
  fullRef.current = full;
  const [mode, setMode] = useState(() => readMapMode(storage()));
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [state, setState] = useState<MapState>({ kind: "loading" });

  const nodes = state.kind === "ready" ? state.nodes : [];
  const named = mapFolderColors(nodes, growth);
  const growthRef = useRef(growth);
  growthRef.current = growth;

  useEffect(() => {
    let disposed = false;
    let map: MapController | undefined;
    let observer: ResizeObserver | undefined;
    const el = container.current;
    // 2本指（ピンチ、Ctrl+ホイール）でだけ拡大する。ふつうのスクロールはページを動かす。
    // 画面いっぱいに広げているときは、ふつうのスクロールでも拡大する
    const onWheel = (e: WheelEvent) => {
      if (!fullRef.current && !e.ctrlKey && !e.metaKey) e.stopPropagation();
    };
    el?.addEventListener("wheel", onWheel, { capture: true });

    void (async () => {
      if (!el) return;
      // ホームの文字と表を先に出し、マップは画面が落ち着いてから作る（ノートが多いと、作るあいだ操作が止まる）
      await afterFirstPaint();
      if (disposed) return;
      if (!(await client.objectIndex.isIndexAvailable())) {
        setState({ kind: "indexing" });
        return;
      }
      const [pages, relations] = await indexRows(client, version);
      const data = buildKnowledgeMap(pages, relations);
      if (disposed) return;
      if (data.nodes.length === 0) {
        setState({ kind: "empty" });
        return;
      }
      // 描くための部品（force-graph）は大きいので、ホームを開いたときに読む
      const { default: ForceGraphImpl } = await import("force-graph");
      if (disposed) return;
      map = createMap(ForceGraphImpl as unknown as () => (element: HTMLElement) => any, el, data, {
        mode: modeRef.current,
        named: mapFolderColors(data.nodes, growthRef.current),
        // 描き終わるまで箱は隠しているので、幅は外側の箱で測る
        size: () => ({
          width: el.clientWidth || el.parentElement?.clientWidth || 600,
          height: fullRef.current ? el.clientHeight || window.innerHeight : MAP_HEIGHT,
        }),
        open: (path) => void client.navigate({ path: `${path}.md` as Path }),
      });
      mapRef.current = map;
      let fittedFull: boolean | undefined;
      observer = new ResizeObserver(() => {
        if (!el.clientWidth) return;
        // 初めて出たときと、全画面にした・戻したときだけ、全体を収め直す
        map?.resize(fittedFull !== fullRef.current);
        fittedFull = fullRef.current;
      });
      observer.observe(el);
      setState({ kind: "ready", nodes: data.nodes, links: data.links.length });
    })().catch((e) => {
      console.error("[vault-web] knowledge map", e);
      if (!disposed) setState({ kind: "error" });
    });

    return () => {
      disposed = true;
      el?.removeEventListener("wheel", onWheel, { capture: true });
      observer?.disconnect();
      map?.destroy();
      mapRef.current = null;
    };
  }, [version]);

  const namedKey = named.join("\n");
  useEffect(() => mapRef.current?.recolor(named), [namedKey]);

  // 広げているあいだは Esc で閉じる（大きさは ResizeObserver が合わせる）
  useEffect(() => {
    if (!full) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, [full]);

  const pickMode = (index: number) => {
    const next = mapModes[index]!;
    if (next === mode) return;
    setMode(next);
    writeMapMode(storage(), next);
    mapRef.current?.show(next);
  };

  const ready = state.kind === "ready";
  const title = t("知識マップ", "Knowledge map");
  const switcher = (
    <SegmentedControl
      items={mapModes.map((m) => ({ label: modeLabels[m] }))}
      activeIndex={mapModes.indexOf(mode)}
      onPick={pickMode}
      takeFocus
      ariaLabel={t("知識マップの表示", "Knowledge map view")}
    />
  );
  const summary = ready ? mapSummary(mode, state.nodes, state.links) : "";
  return (
    <div
      className={full && ready ? "vw-knowledge-map-full" : undefined}
      role={full && ready ? "dialog" : undefined}
      aria-label={full && ready ? title : undefined}
    >
      {ready && (full
        ? (
          <div className="vw-knowledge-map-full-bar">
            <span>{title}</span>
            {switcher}
            <button type="button" className="vw-home-link-button" onClick={onClose}>
              {t("閉じる", "Close")}
            </button>
          </div>
        )
        : (
          <div className="vw-knowledge-map-bar">
            {switcher}
            <p className="vw-home-summary">{summary}</p>
          </div>
        ))}
      {state.kind === "loading" && <Note>{t("読み込み中…", "Loading…")}</Note>}
      {state.kind === "indexing" && (
        <Note>
          {t(
            "ノートの索引を作成しています。完了すると表示されます。",
            "Indexing your notes. The map will appear when it's done.",
          )}
        </Note>
      )}
      {state.kind === "empty" && <Note>{t("ノートがまだありません。", "No notes yet.")}</Note>}
      {state.kind === "error" && (
        <Note>{t("知識マップを表示できませんでした。", "Couldn't display the knowledge map.")}</Note>
      )}
      <div
        ref={container}
        className="vw-knowledge-map"
        role="img"
        aria-label={summary}
        style={{ display: ready ? undefined : "none" }}
      />
      {ready && <Legend client={client} nodes={state.nodes} named={named} />}
    </div>
  );
}

function Note({ children }: { children: string }) {
  return <p className="vw-home-note">{children}</p>;
}

function mapSummary(mode: MapMode, nodes: MapNode[], links: number): string {
  if (mode === "folders") {
    const folders = mapFolders(nodes).length;
    return t(
      `ノート ${nodes.length}件、フォルダ ${folders}個。丸はノート、四角はフォルダ。押すと開きます。`,
      `${nodes.length} notes, ${folders} folders. Circles are notes, squares are folders. Click to open.`,
    );
  }
  return t(
    `ノート ${nodes.length}件、つながり ${links}本。点を押すとノートを開きます。`,
    `${nodes.length} notes, ${links} links. Click a dot to open the note.`,
  );
}

/** どの色がどのフォルダか。名前を押すと（キーボードでも）、そのフォルダの一覧を開く */
function Legend({ client, nodes, named }: { client: Client; nodes: MapNode[]; named: string[] }) {
  const counts = new Map<string, number>();
  for (const n of nodes) {
    const top = topFolder(n.folder);
    counts.set(top, (counts.get(top) ?? 0) + 1);
  }
  const others = [...counts.keys()].filter((folder) => !named.includes(folder));
  const swatch = (folder: string | null) => (
    <span
      className="vw-knowledge-map-swatch"
      style={{ background: folderColor(named, folder), opacity: isTmp(folder ?? "") ? TMP_ALPHA : 1 }}
      aria-hidden="true"
    />
  );
  const item = (folder: string) => (
    <li key={folder}>
      {swatch(folder)}
      <FolderLink client={client} folder={folder} />
      <span className="vw-growth-size">{notesCount(counts.get(folder)!)}</span>
    </li>
  );
  const otherNotes = others.reduce((sum, folder) => sum + counts.get(folder)!, 0);
  return (
    <ul className="vw-growth-legend">
      {named.filter((folder) => counts.has(folder)).map(item)}
      {others.length > 0 && (
        <li>
          <details className="vw-knowledge-map-others">
            <summary>
              {swatch(null)}
              {folderName(null)}
              <span className="vw-growth-size">{notesCount(otherNotes)}</span>
            </summary>
            <ul className="vw-growth-legend">{others.sort().map(item)}</ul>
          </details>
        </li>
      )}
    </ul>
  );
}

function FolderLink({ client, folder }: { client: Client; folder: string }) {
  if (!folder) return <span className="vw-growth-folder">{folderName(folder)}</span>;
  return (
    <a
      className="vw-growth-folder"
      href={encodePageURI(folder)}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        void client.navigate({ path: `${folder}.md` as Path });
      }}
    >
      {folder}
    </a>
  );
}
