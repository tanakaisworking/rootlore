// vault-web: 初回の案内の絵。文字の代わりに意味を運ぶ。
// 色の意味: アクセント色＝GitHub のリポジトリと AI が書いたもの、灰色＝そのほか。線＝つながり（どれも同じ長さ）。
// Rootlore の画面は、実際の画面（左にノート一覧、右にノートの本文、ホームの最近の更新）を簡略にしたもの。実際にない機能は描かない。
// 背景は透明で、色は CSS の変数に任せるので、ライトとダークの両方で背景になじむ。読み上げ用の説明は使わず、見出しと本文が内容を伝える。
import { t } from "../vault_web_i18n.ts";
import { ring, spoke } from "../vault_web_onboarding_geometry.ts";

const stroke = {
  fill: "none",
  stroke: "currentColor",
  "stroke-width": 2,
  "stroke-linecap": "round",
  "stroke-linejoin": "round",
} as const;

function Label({ x, y, text }: { x: number; y: number; text: string }) {
  return (
    <text x={x} y={y} textAnchor="middle" className="vw-ob-label">
      {text}
    </text>
  );
}

/** GitHub のリポジトリ（枝分かれの印と、名前） */
function Repo({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <rect
        x="-46"
        y="-52"
        width="92"
        height="104"
        rx="22"
        className="vw-ob-repo"
      />
      <g
        {...stroke}
        className="vw-ob-repo-mark"
        transform="translate(0 -12) scale(1.1)"
      >
        <circle cx="-12" cy="-14" r="6" />
        <circle cx="-12" cy="16" r="6" />
        <circle cx="14" cy="-2" r="6" />
        <path d="M-12 -8v14M-12 2c0-6 8-4 14-4" />
      </g>
      <text y="38" textAnchor="middle" className="vw-ob-repo-name">
        GitHub
      </text>
    </g>
  );
}

function Laptop({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`} {...stroke} className="vw-ob-node">
      <rect x="-20" y="-16" width="40" height="26" rx="4" />
      <path d="M-26 16h52" />
    </g>
  );
}

function WindowsPanes({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`} className="vw-ob-node vw-ob-fill">
      <rect x="-18" y="-18" width="16" height="16" rx="2" />
      <rect x="2" y="-18" width="16" height="16" rx="2" />
      <rect x="-18" y="2" width="16" height="16" rx="2" />
      <rect x="2" y="2" width="16" height="16" rx="2" />
    </g>
  );
}

function Browser({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`} {...stroke} className="vw-ob-node">
      <rect x="-24" y="-18" width="48" height="36" rx="6" />
      <path d="M-24 -7h48" />
      <circle cx="-16" cy="-12.5" r="1" />
      <circle cx="-10" cy="-12.5" r="1" />
    </g>
  );
}

function Gem({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`} {...stroke} className="vw-ob-node">
      <path d="M-14 -8l8-12h12l8 12-14 20z" />
      <path d="M-14 -8h28M-4 -8l4 20 4-20" />
    </g>
  );
}

function Spark({ x, y, s = 1 }: { x: number; y: number; s?: number }) {
  return (
    <g transform={`translate(${x} ${y}) scale(${s})`} className="vw-ob-ai">
      <path d="M0 -20c2 12 8 18 20 20-12 2-18 8-20 20-2-12-8-18-20-20 12-2 18-8 20-20z" />
    </g>
  );
}

function Server({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`} {...stroke} className="vw-ob-node">
      <rect x="-20" y="-18" width="40" height="14" rx="4" />
      <rect x="-20" y="2" width="40" height="14" rx="4" />
      <circle cx="-11" cy="-11" r="1.2" />
      <circle cx="-11" cy="9" r="1.2" />
    </g>
  );
}

function Cloud({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`} {...stroke} className="vw-ob-node">
      <path d="M-18 12a10 10 0 010-20 14 14 0 0127-4 11 11 0 013 24z" />
    </g>
  );
}

/** Rootlore の画面（簡略）。左にノート一覧、右にノートの本文。本文の線は枠の中に収める */
function AppWindow({
  x,
  y,
  w,
  h,
}: {
  x: number;
  y: number;
  w: number;
  h: number;
}) {
  const side = 78;
  const widths = [
    w - side - 40,
    w - side - 70,
    w - side - 52,
    w - side - 90,
    w - side - 60,
  ];
  return (
    <g transform={`translate(${x} ${y})`}>
      <rect width={w} height={h} rx="12" className="vw-ob-win" />
      <path d={`M${side} 0v${h}`} className="vw-ob-win-rule" />
      <path d={`M0 24H${w}`} className="vw-ob-win-rule" />
      <circle cx="12" cy="12" r="2.5" className="vw-ob-win-dot" />
      <circle cx="22" cy="12" r="2.5" className="vw-ob-win-dot" />
      <circle cx="32" cy="12" r="2.5" className="vw-ob-win-dot" />
      {[0, 1, 2, 3].map((i) => (
        <g key={i}>
          <rect
            x="12"
            y={38 + i * 20}
            width="9"
            height="11"
            rx="2"
            className={i === 0 ? "vw-ob-file-on" : "vw-ob-file"}
          />
          <rect
            x="27"
            y={40 + i * 20}
            width={[34, 28, 36, 24][i]}
            height="7"
            rx="3.5"
            className={i === 0 ? "vw-ob-bar-on" : "vw-ob-bar"}
          />
        </g>
      ))}
      <rect
        x={side + 16}
        y="38"
        width="86"
        height="11"
        rx="5.5"
        className="vw-ob-bar-strong"
      />
      {widths.map((lw, i) => (
        <rect
          key={i}
          x={side + 16}
          y={60 + i * 17}
          width={lw}
          height="6"
          rx="3"
          className="vw-ob-bar"
        />
      ))}
    </g>
  );
}

/** 画面1: 中央の GitHub のリポジトリに、どこからでもつながる（Mac・Windows・VM・クラウド・ブラウザ・Obsidian・AI） */
export function HubArt() {
  const cx = 195;
  const cy = 172;
  const items = [
    { node: Laptop, label: "Mac" },
    { node: WindowsPanes, label: "Windows" },
    { node: Server, label: "VM" },
    { node: Cloud, label: t("クラウド", "Cloud") },
    { node: Browser, label: t("ブラウザ", "Browser") },
    { node: Gem, label: "Obsidian" },
    { node: Spark, label: "AI" },
  ];
  const points = ring(items.length, cx, cy, 140);
  return (
    <svg
      viewBox="0 0 390 340"
      className="vw-ob-art"
      aria-hidden="true"
      focusable="false"
    >
      <g className="vw-ob-lines">
        {points.map(([px, py]) => (
          <path key={`${px}`} d={spoke(cx, cy, px, py)} />
        ))}
      </g>
      <Repo x={cx} y={cy} />
      {items.map(({ node: Node, label }, i) => {
        const [px, py] = points[i]!;
        return (
          <g key={label}>
            <Node x={px} y={py} />
            <Label x={px} y={py + 38} text={label} />
          </g>
        );
      })}
    </svg>
  );
}

/**
 * 画面2: 画面の外にいる AI がノートに書き込み、その変更が「最近の更新」の一番上に加わる（新しい順）。
 * 題名は AI アプリ（MCP）から書いたときに実際に付く形（worker/notes.ts: 「Rootlore: ノート名 (MCP)」）。
 * 強調の色は、加わった履歴の行だけ。動きは CSS（動きを減らす設定では止まり、加わった状態の絵になる）
 */
export function HistoryArt() {
  const rows = [
    {
      y: 214,
      date: "12/23",
      title: "Rootlore: " + t("議事録", "Meeting notes") + " (MCP)",
      isNew: true,
    },
    {
      y: 256,
      date: "12/22",
      title: t("料金方針を更新", "Update pricing policy"),
      isNew: false,
    },
    {
      y: 298,
      date: "12/21",
      title: t("議事録を3件追加", "Add 3 meeting notes"),
      isNew: false,
    },
  ];
  return (
    <svg
      viewBox="0 0 390 340"
      className="vw-ob-art"
      aria-hidden="true"
      focusable="false"
    >
      <Spark x={36} y={78} s={1.1} />
      <path d="M68 78h30" className="vw-ob-line vw-ob-flow" />
      <path d="M92 70l8 8-8 8" {...stroke} className="vw-ob-head" />
      <AppWindow x={108} y={8} w={262} h={140} />
      <g className="vw-ob-feed">
        {rows.map((r) => (
          <g
            key={r.date}
            className={r.isNew ? "vw-ob-new-row" : "vw-ob-old-row"}
          >
            <rect
              x="20"
              y={r.y - 6}
              width="350"
              height="38"
              rx="10"
              className={r.isNew ? "vw-ob-row-ai" : "vw-ob-row"}
            />
            <text x="34" y={r.y + 18} className="vw-ob-date">
              {r.date}
            </text>
            <text x="78" y={r.y + 18} className="vw-ob-commit">
              {r.title}
            </text>
          </g>
        ))}
      </g>
      <path d="M239 156v36" className="vw-ob-line vw-ob-flow" />
      <path d="M231 186l8 8 8-8" {...stroke} className="vw-ob-head" />
    </svg>
  );
}

/** 画面3: GitHub のリポジトリを選ぶと、自分のノートが Rootlore の画面に開く（左から右） */
export function ConnectArt() {
  return (
    <svg
      viewBox="0 0 390 340"
      className="vw-ob-art"
      aria-hidden="true"
      focusable="false"
    >
      <Repo x={64} y={170} />
      <path d="M126 170h40" className="vw-ob-line vw-ob-flow" />
      <path d="M158 160l10 10-10 10" {...stroke} className="vw-ob-head" />
      <AppWindow x={184} y={80} w={190} h={180} />
    </svg>
  );
}

function FolderNode({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`} {...stroke} className="vw-ob-node">
      <path d="M-32 -20a5 5 0 015-5h16l8 9h30a5 5 0 015 5v31a5 5 0 01-5 5h-54a5 5 0 01-5-5z" />
      <path d="M-18 2h36M-18 12h24" />
    </g>
  );
}

/** 双方向のつながり。上の矢印が右へ、下の矢印が左へ */
function BothWays({ from, to, y, on }: { from: number; to: number; y: number; on: boolean }) {
  return (
    <g className={on ? "vw-ob-link-on" : undefined}>
      <path d={`M${from} ${y - 9}H${to}`} className="vw-ob-line vw-ob-flow" />
      <path d={`M${to - 7} ${y - 16}l7 7-7 7`} {...stroke} className="vw-ob-head" />
      <path d={`M${to} ${y + 9}H${from}`} className="vw-ob-line vw-ob-flow" />
      <path d={`M${from + 7} ${y + 2}l-7 7 7 7`} {...stroke} className="vw-ob-head" />
    </g>
  );
}

function CheckBadge({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <circle r="11" className="vw-ob-repo" />
      <path d="M-5 0l4 4 7-8" {...stroke} className="vw-ob-repo-mark" />
    </g>
  );
}

/**
 * Obsidian のセットアップ: GitHub ⇄ パソコンのフォルダ ⇄ Obsidian。
 * 今の画面で作るつながりをアクセント色にし、できたつながりには印を付ける。
 * folder は、フォルダまではつながり、Obsidian での登録を確かめられていない終わりの画面
 */
export function ObsidianArt({ stage }: { stage: "plan" | "open" | "folder" | "done" }) {
  const y = 62;
  return (
    <svg viewBox="0 0 390 130" className="vw-ob-art vw-ob-art-flat" aria-hidden="true" focusable="false">
      <Repo x={56} y={y} />
      <BothWays from={112} to={158} y={y} on={stage !== "open"} />
      <FolderNode x={204} y={y} />
      <Label x={204} y={y + 48} text={t("フォルダ", "Folder")} />
      <BothWays from={250} to={296} y={y} on={stage === "open" || stage === "done"} />
      <g transform={`translate(338 ${y}) scale(1.6)`}>
        <Gem x={0} y={0} />
      </g>
      <Label x={338} y={y + 48} text="Obsidian" />
      {stage !== "plan" && <CheckBadge x={135} y={y - 34} />}
      {stage === "done" && <CheckBadge x={273} y={y - 34} />}
    </svg>
  );
}
