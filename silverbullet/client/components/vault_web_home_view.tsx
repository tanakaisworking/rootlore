// vault-web: ホームの画面。上から草のグラフ、グロースグラフ、最近の更新、知識マップ。
// 中身は vault_web_home.ts が GitHub から取って homeState に残す。知識マップは vault_web_knowledge_map_view.tsx。
// 設定のページと同じく、本文の代わりに出す（vault_web_dialogs.tsx の VaultWebPageView から）。
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { Client } from "../client.ts";
import { t } from "../vault_web_i18n.ts";
import { PageFrame } from "./vault_web_page_frame.tsx";
import { ConnectButton } from "./vault_web_connect_card.tsx";
import { getHomeState, type HomeState, selectDay, subscribeHome } from "../vault_web_home.ts";
import { RecentUpdates } from "./vault_web_home_timeline.tsx";
import { type ActivityDay, activityDays, niceMax } from "../vault_web_activity.ts";
import { type Growth, growthFolders } from "../vault_web_growth.ts";
import { folderColor, folderName, notesCount } from "../vault_web_folder_legend.ts";
import { KnowledgeMap } from "./vault_web_knowledge_map_view.tsx";

function useHomeState(): HomeState {
  const [state, setState] = useState(getHomeState());
  useEffect(() => subscribeHome(() => setState(getHomeState())), []);
  return state;
}

export function HomeView({ client }: { client: Client }) {
  const state = useHomeState();
  const [mapFull, setMapFull] = useState(false);
  const days =
    Array.isArray(state.activity) ? activityDays(state.activity, Date.now()) : undefined;
  // まだ GitHub に繋いでいないときは、4つの欄が何を出す場所かを、見本つきで見せる。
  // 繋ぐ前に「ここに何が出るのか」が分かるようにするため（操作の行き止まりにしない）
  if (client.bootConfig.connected === false) return <DisconnectedHome client={client} />;
  return (
    <PageFrame title={t("ホーム", "Home")} className="vw-home">
        <Section title={t("更新の記録", "Contributions")}>
          {days ? (
            <ContributionGraph days={days} selected={state.day} />
          ) : (
            <ActivityStatus activity={state.activity} />
          )}
        </Section>
        <Section title={t("成長の記録", "Growth")}>
          {state.growth ? (
            <GrowthGraph growth={state.growth} />
          ) : (
            <GrowthStatus growth={state.growth} />
          )}
        </Section>
        <Section title={t("最近の更新", "Recent updates")}>
          <RecentUpdates client={client} state={state} />
        </Section>
        <Section
          title={t("知識マップ", "Knowledge map")}
          action={
            // 元のコマンド（Graph: Global Page Map）は iframe の中で eval して描くが、
            // CSP（scripts/build.mjs）で止まり、枠だけになる。ホームのマップをそのまま広げる
            <button type="button" className="vw-home-link-button" onClick={() => setMapFull(true)}>
              {t("全画面で開く", "Open full screen")}
            </button>
          }
        >
          <KnowledgeMap
            client={client}
            version={state.version}
            growth={state.growth}
            full={mapFull}
            onClose={() => setMapFull(false)}
          />
        </Section>
    </PageFrame>
  );
}


/**
 * まだ GitHub に繋いでいないときのホーム。
 * 4つの欄（更新の記録・成長の記録・最近の更新・知識マップ）が、それぞれ何を出す場所かを、
 * 見本と一緒に見せる。上に接続の案内を置く
 */
function DisconnectedHome({ client }: { client: Client }) {
  return (
    <PageFrame title={t("ホーム", "Home")} className="vw-home">
      <section className="vw-home-welcome">
        <h2>{t("ノートを読み込みますか", "Load your notes?")}</h2>
        <p>
          {t(
            "GitHubのリポジトリにつなぐと、ノートが読めるようになります。",
            "Connect a GitHub repository to read your notes.",
          )}
        </p>
        <ConnectButton client={client} className="vw-home-connect" />
      </section>

      <Section title={t("更新の記録", "Contributions")}>
        <div className="vw-home-preview" aria-hidden="true">
          {Array.from({ length: 7 * 16 }, (_, i) => (
            <i key={i} data-level={[0, 0, 1, 0, 2, 0, 0, 3, 0, 1, 0, 0, 2, 0, 0, 1][i % 16]} />
          ))}
        </div>
      </Section>

      <Section title={t("成長の記録", "Growth")}>
        <div className="vw-home-preview vw-home-preview-growth" aria-hidden="true">
          <span style={{ height: "38%" }} />
          <span style={{ height: "52%" }} />
          <span style={{ height: "64%" }} />
          <span style={{ height: "79%" }} />
          <span style={{ height: "88%" }} />
        </div>
      </Section>

      <Section title={t("最近の更新", "Recent updates")}>
        <ol className="vw-home-commits vw-home-preview-list" aria-hidden="true">
          <li className="vw-home-commit">
            <div className="vw-home-commit-line">
              <span className="vw-home-commit-date">11/07</span>
              <span className="vw-home-commit-title">
                {t("料金方針を更新。新しいプラン案を追記", "Update pricing policy and add a draft plan")}
              </span>
            </div>
            <div className="vw-home-files">
              <span>{t("料金方針", "Pricing policy")}</span>
              <span>{t("プラン案", "Draft plan")}</span>
            </div>
          </li>
          <li className="vw-home-commit">
            <div className="vw-home-commit-line">
              <span className="vw-home-commit-date">11/06</span>
              <span className="vw-home-commit-title">{t("議事録を3件追加", "Add 3 meeting notes")}</span>
            </div>
            <div className="vw-home-files">
              <span>{t("議事録", "Meeting notes")}</span>
              <span className="vw-home-file-more">{t("ほか2件", "+2 more")}</span>
            </div>
          </li>
        </ol>
      </Section>

      <Section title={t("知識マップ", "Knowledge map")}>
        <div className="vw-home-preview vw-home-preview-map" aria-hidden="true">
          <svg viewBox="0 0 320 120" role="presentation">
            <line x1="60" y1="40" x2="150" y2="70" />
            <line x1="150" y1="70" x2="250" y2="35" />
            <line x1="150" y1="70" x2="210" y2="100" />
            <line x1="60" y1="40" x2="90" y2="95" />
            <circle cx="60" cy="40" r="7" />
            <circle cx="150" cy="70" r="9" />
            <circle cx="250" cy="35" r="6" />
            <circle cx="210" cy="100" r="6" />
            <circle cx="90" cy="95" r="5" />
          </svg>
        </div>
      </Section>
    </PageFrame>
  );
}

function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <section className="vw-home-section">
      <div className="vw-home-section-header">
        <h2>{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function Note({ children }: { children: ComponentChildren }) {
  return <p className="vw-home-note">{children}</p>;
}

// --- 草のグラフとグロースグラフ ---

function ActivityStatus({ activity }: { activity: HomeState["activity"] }) {
  if (activity === "pending") {
    return (
      <Note>
        {t(
          "GitHubで集計中です。しばらくしてから「最新の状態に更新」を押してください。",
          "GitHub is still counting. Press Refresh from GitHub in a moment.",
        )}
      </Note>
    );
  }
  if (activity === null) {
    return (
      <Note>
        {t(
          "更新の記録を取得できませんでした。サイドバーの「最新の状態に更新」から再度お試しください。",
          "Couldn't load the update history. Try again with Refresh from GitHub in the sidebar.",
        )}
      </Note>
    );
  }
  return <Note>{t("読み込み中…", "Loading…")}</Note>;
}

const locale = t("ja-JP", "en-US");
const monthFormat = new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" });
const dayFormat = new Intl.DateTimeFormat(locale, {
  year: "numeric",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

const updates = (n: number) => t(`${n}回`, `${n} ${n === 1 ? "update" : "updates"}`);

/** 月が変わる列に、月の名前を出す */
function monthLabels(days: ActivityDay[]): { column: number; label: string }[] {
  const labels: { column: number; label: string }[] = [];
  let last = "";
  for (const d of days) {
    if (d.row !== 0 && d !== days[0]) continue;
    const month = d.date.slice(0, 7);
    if (month === last) continue;
    last = month;
    labels.push({ column: d.column, label: monthFormat.format(new Date(d.date)) });
  }
  // いちばん左の月は、列が足りず次の月と重なるなら出さない
  if (labels.length > 1 && labels[1]!.column - labels[0]!.column < 3) labels.shift();
  return labels;
}

const CELL = 11;
const GAP = 3;
const LEFT = 28;
const TOP = 16;

function ContributionGraph({ days, selected }: { days: ActivityDay[]; selected?: string }) {
  const total = days.reduce((sum, d) => sum + d.count, 0);
  const columns = Math.max(...days.map((d) => d.column)) + 1;
  const width = LEFT + columns * (CELL + GAP);
  const height = TOP + 7 * (CELL + GAP);
  const weekdays = t("日月火水木金土", "SMTWTFS");
  // Tab で止まるのは選んだ日（無ければ最後の日）だけ。ほかの日へは矢印キーで動く（365 個を Tab で通らせない）
  const tabbable = days.some((d) => d.date === selected) ? selected : days[days.length - 1]?.date;
  const moveFocus = (e: KeyboardEvent, index: number) => {
    // 日は週ごとの列（日曜から土曜）の順に並ぶ。上下は前後の日、左右は 7 日ずれた日
    const step = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 }[e.key];
    if (step === undefined) return false;
    const next = days[index + step];
    if (!next) return true;
    e.preventDefault();
    const svg = (e.currentTarget as Element).closest("svg");
    (svg?.querySelector('[data-date="' + next.date + '"]') as SVGElement | null)?.focus();
    return true;
  };
  return (
    <div>
      <p className="vw-home-summary">
        {t(`過去1年で ${updates(total)}更新`, `${updates(total)} in the last year`)}
      </p>
      <div className="vw-home-graph-scroll">
        <svg
          className="vw-contrib"
          viewBox={`0 0 ${width} ${height}`}
          width={width}
          height={height}
          role="group"
          aria-label={t(`過去1年で ${updates(total)}更新`, `${updates(total)} in the last year`)}
        >
          {monthLabels(days).map((m) => (
            <text key={m.column} x={LEFT + m.column * (CELL + GAP)} y={10} className="vw-graph-label">
              {m.label}
            </text>
          ))}
          {[1, 3, 5].map((row) => (
            <text
              key={row}
              x={0}
              y={TOP + row * (CELL + GAP) + CELL - 2}
              className="vw-graph-label"
            >
              {t(weekdays[row]!, ["", "Mon", "", "Wed", "", "Fri", ""][row]!)}
            </text>
          ))}
          {days.map((d, index) => {
            const label = t(
              `${dayFormat.format(new Date(d.date))}: ${updates(d.count)}`,
              `${updates(d.count)} on ${dayFormat.format(new Date(d.date))}`,
            );
            return (
              <g
                key={d.date}
                className="vw-contrib-day"
                role="button"
                tabindex={d.date === tabbable ? 0 : -1}
                aria-pressed={d.date === selected}
                aria-label={label}
                data-date={d.date}
                onClick={() => void selectDay(d.date)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    void selectDay(d.date);
                  } else moveFocus(e, index);
                }}
              >
                <rect
                  x={LEFT + d.column * (CELL + GAP)}
                  y={TOP + d.row * (CELL + GAP)}
                  width={CELL}
                  height={CELL}
                  rx={2}
                  className={`vw-contrib-cell vw-level-${d.level}`}
                />
                <title>{label}</title>
              </g>
            );
          })}
        </svg>
      </div>
      <p className="vw-home-note">
        {selected
          ? t("日を選んでいます。もう一度押すと全期間に戻ります。", "A day is selected. Press it again to show all.")
          : t("日を押すと、その日の更新だけを下に表示します（UTC）。", "Press a day to show only its updates below (UTC).")}
      </p>
      <div className="vw-contrib-legend" aria-hidden="true">
        {t("少ない", "Less")}
        {[0, 1, 2, 3, 4].map((level) => (
          <svg key={level} width={CELL} height={CELL}>
            <rect width={CELL} height={CELL} rx={2} className={`vw-contrib-cell vw-level-${level}`} />
          </svg>
        ))}
        {t("多い", "More")}
      </div>
    </div>
  );
}

const G_WIDTH = 720;
const G_HEIGHT = 240;
const G_LEFT = 52;
const G_RIGHT = 12;
const G_TOP = 12;
const G_BOTTOM = 26;
const DAY_MS = 86400000;

const numberFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
const localMonthFormat = new Intl.DateTimeFormat(locale, { month: "short" });
const localDayFormat = new Intl.DateTimeFormat(locale, {
  year: "numeric",
  month: "short",
  day: "numeric",
});

/** バイト数を KB / MB で */
function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${numberFormat.format(bytes / 1024 / 1024)}MB`;
  if (bytes >= 1024) return `${numberFormat.format(Math.round(bytes / 1024))}KB`;
  return `${bytes}B`;
}

/** 月が変わるところの位置（多いときは間引く） */
function monthTicks(start: number, end: number): number[] {
  const ticks: number[] = [];
  const d = new Date(start);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  d.setMonth(d.getMonth() + 1);
  while (d.getTime() <= end) {
    ticks.push(d.getTime());
    d.setMonth(d.getMonth() + 1);
  }
  const step = Math.ceil(ticks.length / 12);
  return ticks.filter((_, i) => i % step === 0);
}

function GrowthStatus({ growth }: { growth: HomeState["growth"] }) {
  if (growth === null) {
    return (
      <Note>
        {t(
          "成長の記録を取得できませんでした。サイドバーの「最新の状態に更新」から再度お試しください。",
          "Couldn't load the growth history. Try again with Refresh from GitHub in the sidebar.",
        )}
      </Note>
    );
  }
  return <Note>{t("読み込み中…", "Loading…")}</Note>;
}

function GrowthGraph({ growth }: { growth: Growth }) {
  const { times, series } = growth;
  const named = growthFolders(growth);
  if (times.length === 0 || series.length === 0) {
    return <Note>{t("まだ記録がありません。", "No history yet.")}</Note>;
  }
  const end = Math.max(Date.now(), times[times.length - 1]!);
  const start = Math.min(times[0]!, end - DAY_MS);
  const totals = times.map((_, k) => series.reduce((sum, s) => sum + s.values[k]!, 0));
  // 目盛りは KB か MB の切りのよい数（10MB、20MB …）にする
  const peak = Math.max(...totals);
  const unit = peak >= 1024 * 1024 ? 1024 * 1024 : 1024;
  const max = niceMax(peak / unit) * unit;
  const plotW = G_WIDTH - G_LEFT - G_RIGHT;
  const plotH = G_HEIGHT - G_TOP - G_BOTTOM;
  const x = (time: number) => G_LEFT + ((time - start) / (end - start)) * plotW;
  const y = (v: number) => G_TOP + plotH - (v / max) * plotH;
  // 量はコミットした時点で変わるので、階段の形にする（最後の時点から今までは横ばい）
  const steps = (values: number[]): [number, number][] => {
    const pts: [number, number][] = [];
    values.forEach((v, k) => {
      if (k > 0) pts.push([x(times[k]!), y(values[k - 1]!)]);
      pts.push([x(times[k]!), y(v)]);
    });
    pts.push([x(end), y(values[values.length - 1]!)]);
    return pts;
  };
  const xy = ([px, py]: [number, number]) => `${px.toFixed(1)},${py.toFixed(1)}`;
  let below = times.map(() => 0);
  const areas = series.map((s, i) => {
    const above = below.map((v, k) => v + s.values[k]!);
    const upper = steps(above);
    const lower = steps(below).reverse();
    below = above;
    return {
      key: s.folder ?? "(other)",
      color: folderColor(named, s.folder),
      gradient: `vw-growth-gradient-${i}`,
      d: `M${upper.map(xy).join("L")}L${lower.map(xy).join("L")}Z`,
      edge: `M${upper.map(xy).join("L")}`,
      title: `${folderName(s.folder)}: ${formatSize(s.values[s.values.length - 1]!)}`,
    };
  });
  const summary = t(
    `ノート ${notesCount(growth.totalNotes)}・合計 ${formatSize(growth.totalBytes)}`,
    `${notesCount(growth.totalNotes)}, ${formatSize(growth.totalBytes)} in total`,
  );
  return (
    <div>
      <p className="vw-home-summary">
        {summary}
        {t(
          `（${localDayFormat.format(new Date(times[0]!))}から。フォルダごとのノートの量）`,
          ` since ${localDayFormat.format(new Date(times[0]!))}, by folder`,
        )}
      </p>
      <svg
        className="vw-growth"
        viewBox={`0 0 ${G_WIDTH} ${G_HEIGHT}`}
        role="img"
        aria-label={summary}
      >
        {/* qkitzero/github-contribution-growth-graph と同じく、上ほど濃く下ほど透ける塗りと、上の端の線 */}
        <defs>
          {areas.map((a) => (
            <linearGradient
              key={a.gradient}
              id={a.gradient}
              gradientUnits="userSpaceOnUse"
              x1={0}
              x2={0}
              y1={G_TOP}
              y2={G_TOP + plotH}
            >
              <stop offset="0" stopColor={a.color} stopOpacity={0.69} />
              <stop offset="1" stopColor={a.color} stopOpacity={0.06} />
            </linearGradient>
          ))}
        </defs>
        <rect x={G_LEFT} y={G_TOP} width={plotW} height={plotH} className="vw-growth-plot" />
        {[0, max / 2, max].map((v) => (
          <g key={v}>
            <line x1={G_LEFT} x2={G_WIDTH - G_RIGHT} y1={y(v)} y2={y(v)} className="vw-growth-grid" />
            <text x={G_LEFT - 6} y={y(v) + 4} textAnchor="end" className="vw-graph-label">
              {formatSize(v)}
            </text>
          </g>
        ))}
        {monthTicks(start, end).map((time) => (
          <text key={time} x={x(time)} y={G_HEIGHT - 6} textAnchor="middle" className="vw-graph-label">
            {localMonthFormat.format(new Date(time))}
          </text>
        ))}
        {areas.map((a) => (
          <path key={a.key} d={a.d} fill={`url(#${a.gradient})`}>
            <title>{a.title}</title>
          </path>
        ))}
        {areas.map((a) => (
          <path key={a.key} d={a.edge} stroke={a.color} className="vw-growth-edge" />
        ))}
      </svg>
      <ul className="vw-growth-legend">
        {series.map((s) => (
          <li key={s.folder ?? "(other)"}>
            <span
              className="vw-growth-swatch"
              style={{ borderColor: folderColor(named, s.folder) }}
              aria-hidden="true"
            />
            <span className="vw-growth-folder">{folderName(s.folder)}</span>
            <span className="vw-growth-size">
              {formatSize(s.values[s.values.length - 1]!)}
              {t("・", " · ")}
              {notesCount(s.notes)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
