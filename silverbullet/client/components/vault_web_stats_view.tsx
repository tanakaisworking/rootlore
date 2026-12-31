// vault-web: 「統計」タブ。いちばん上に知識マップ（目玉）、続けて AI の記憶を解剖する計器盤で、書き手の内訳（人 / AI / 不明）、更新の記録（草）、
// 成長の記録、よく更新されているノートと Vault の構成を出す。どれも取得済みのコミット・草・成長の記録から作り、
// 集計は vault_web_stats.ts の純粋な関数（LLM なし）。取得はホームと同じ（vault_web_home.ts）で、通信は増やさない。
import { useEffect, useMemo, useState } from "preact/hooks";
import type { Client } from "../client.ts";
import { encodePageURI, type Path } from "@silverbulletmd/silverbullet/lib/ref";
import { t } from "../vault_web_i18n.ts";
import { PageFrame } from "./vault_web_page_frame.tsx";
import { ConnectButton } from "./vault_web_connect_card.tsx";
import { Note, Section } from "./vault_web_home_parts.tsx";
import {
  dateFormat,
  ensureHomeData,
  getRepo,
  type HomeState,
  loadMore,
  showDay,
} from "../vault_web_home.ts";
import { KnowledgeMap } from "./vault_web_knowledge_map_view.tsx";
import { useHomeState } from "../vault_web_home_state_hook.ts";
import { type ActivityDay, activityDays, niceMax } from "../vault_web_activity.ts";
import { type Growth, growthFolders } from "../vault_web_growth.ts";
import { folderColor, folderName, notesCount } from "../vault_web_folder_legend.ts";
import { defaultPrefs, mergeTimeline, readPrefs, type TimelineCommit } from "../vault_web_timeline.ts";
import {
  composition,
  defaultStatsPrefs,
  filterByPeriod,
  formatDateSafe,
  growthWithout,
  hotspots,
  PERIODS,
  type Period,
  type Provenance,
  type RankedItem,
  readStatsPrefs,
  type StatsPrefs,
  summarizeProvenance,
  topLevelFolds,
  type WeekBucket,
  weeklyTrend,
  writeStatsPrefs,
} from "../vault_web_stats.ts";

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

function ContributionGraph(
  { days, selected, onPick }: { days: ActivityDay[]; selected?: string; onPick: (date: string) => void },
) {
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
            // 押すとホームが開く（絞り込みの切り替えではない）ので、aria-pressed は付けず、行き先を名前で伝える
            const label = t(
              `${dayFormat.format(new Date(d.date))}: ${updates(d.count)}。押すとその日のタイムラインを開きます`,
              `${updates(d.count)} on ${dayFormat.format(new Date(d.date))}. Opens that day's timeline`,
            );
            return (
              <g
                key={d.date}
                className="vw-contrib-day"
                role="button"
                tabindex={d.date === tabbable ? 0 : -1}
                data-selected={d.date === selected ? "true" : undefined}
                aria-label={label}
                data-date={d.date}
                onClick={() => onPick(d.date)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onPick(d.date);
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
        {t(
          "日を押すと、ホームのタイムラインをその日の更新だけに絞って開きます（UTC）。",
          "Press a day to open Home with the timeline filtered to that day (UTC).",
        )}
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

const HEADLINE_NOTES = 10;

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

const percent = (share: number) => Math.round(share * 1000) / 10 + "%";

const PERIOD_LABEL: Record<Period, () => string> = {
  "7d": () => t("直近7日", "Last 7 days"),
  "30d": () => t("直近30日", "Last 30 days"),
  all: () => t("取得済みの全期間", "All loaded"),
};

export function StatsView({ client }: { client: Client }) {
  const state = useHomeState();
  const repo = getRepo();
  const [mapFull, setMapFull] = useState(false);
  const [period, setPeriod] = useState<Period>("all");
  const [prefs, setPrefs] = useState<StatsPrefs>(() => (repo ? readStatsPrefs(storage(), repo) : defaultStatsPrefs()));
  const connected = client.bootConfig.connected !== false;
  // ホームを開かずにここへ来ても、保存済みの中身をすぐ出し、裏で確かめる（通信はホームと同じ分だけ）
  useEffect(() => {
    if (connected) ensureHomeData();
  }, [connected]);
  const commits = useMemo(
    () => (state.timeline ? mergeTimeline(state.timeline, state.extra ?? [], Infinity) : state.timeline),
    [state.timeline, state.extra],
  );
  if (!connected) return <DisconnectedStats client={client} />;
  // 畳むフォルダはホームの「最近の更新」の設定と同じもの（直す場所は1つ）
  const folds = repo ? readPrefs(storage(), repo).folders : defaultPrefs().folders;
  const setExclude = (excludeFolded: boolean) => {
    const next = { ...prefs, excludeFolded };
    setPrefs(next);
    if (repo) writeStatsPrefs(storage(), repo, next);
  };
  const pickDay = (day: string) => {
    void showDay(day);
    void client.runCommandByName("Navigate: Home").catch((e) => client.reportError(e, "open page"));
  };
  return (
    <PageFrame title={t("統計", "Stats")} className="vw-home vw-stats">
      <Section
        title={t("知識マップ", "Knowledge map")}
        action={
          // 元のコマンド（Graph: Global Page Map）は iframe の中で eval して描くが、
          // CSP（scripts/build.mjs）で止まり、枠だけになる。統計のマップをそのまま広げる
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
      <Section
        title={t("人とAIの書き分け", "Who wrote what")}
        action={<PeriodSwitch period={period} onChange={setPeriod} />}
      >
        <WriterStats commits={commits} period={period} state={state} />
      </Section>
      <Section title={t("更新の記録", "Contributions")}>
        {Array.isArray(state.activity) ? (
          <ContributionGraph days={activityDays(state.activity, Date.now())} selected={state.day} onPick={pickDay} />
        ) : (
          <ActivityStatus activity={state.activity} />
        )}
      </Section>
      <Section
        title={t("成長の記録", "Growth")}
        action={<ExcludeToggle checked={prefs.excludeFolded} onChange={setExclude} folds={folds} />}
      >
        {state.growth ? (
          <GrowthGraph growth={prefs.excludeFolded ? growthWithout(state.growth, folds) : state.growth} />
        ) : (
          <GrowthStatus growth={state.growth} />
        )}
      </Section>
      <Section title={t("記憶の健康診断", "Memory health")}>
        <Health client={client} commits={commits} growth={state.growth} folds={folds} exclude={prefs.excludeFolded} />
      </Section>
    </PageFrame>
  );
}

function DisconnectedStats({ client }: { client: Client }) {
  return (
    <PageFrame title={t("統計", "Stats")} className="vw-home vw-stats">
      <section className="vw-home-welcome">
        <h2>{t("ノートを読み込みますか", "Load your notes?")}</h2>
        <p>
          {t(
            "GitHubのリポジトリにつなぐと、AIと人がどう書いたか、ノートがどう育ったかを見られます。",
            "Connect a GitHub repository to see who wrote what and how your notes grew.",
          )}
        </p>
        <ConnectButton client={client} className="vw-home-connect" />
      </section>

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

      <Section title={t("統計", "Stats")}>
        <div className="vw-home-preview" aria-hidden="true">
          {Array.from({ length: 7 * 16 }, (_, i) => (
            <i key={i} data-level={[0, 0, 1, 0, 2, 0, 0, 3, 0, 1, 0, 0, 2, 0, 0, 1][i % 16]} />
          ))}
        </div>
      
        <div className="vw-home-preview vw-home-preview-growth" aria-hidden="true">
          <span style={{ height: "38%" }} />
          <span style={{ height: "52%" }} />
          <span style={{ height: "64%" }} />
          <span style={{ height: "79%" }} />
          <span style={{ height: "88%" }} />
        </div>
      </Section>
    </PageFrame>
  );
}

function PeriodSwitch({ period, onChange }: { period: Period; onChange: (p: Period) => void }) {
  return (
    <div className="vw-timeline-filter" role="group" aria-label={t("期間", "Period")}>
      {PERIODS.map((p) => (
        <button key={p} type="button" className="vw-home-link-button" aria-pressed={period === p} onClick={() => onChange(p)}>
          {PERIOD_LABEL[p]()}
        </button>
      ))}
    </div>
  );
}

function ExcludeToggle(
  { checked, onChange, folds }: { checked: boolean; onChange: (v: boolean) => void; folds: readonly string[] },
) {
  const names = topLevelFolds(folds).join(", ");
  return (
    <label
      className="vw-timeline-check vw-stats-toggle"
      title={t(
        "除くフォルダはホームの「最近の更新」の表示の設定（1 行に畳むフォルダ）と同じです。いちばん上のフォルダだけが対象です。",
        "Uses the same folders as Display options in Recent updates on Home (top-level folders only).",
      )}
    >
      <input type="checkbox" checked={checked} onChange={(e) => onChange((e.target as HTMLInputElement).checked)} />
      {t("一時・取り込みフォルダを除く", "Exclude temporary / import folders")}
      {names && <span className="vw-stats-toggle-names">{"（" + names + "）"}</span>}
    </label>
  );
}

// --- 人とAI ---

function WriterStats(
  { commits, period, state }: { commits: TimelineCommit[] | null | undefined; period: Period; state: HomeState },
) {
  if (commits === undefined) return <Note>{t("読み込み中…", "Loading…")}</Note>;
  if (commits === null) {
    return (
      <Note>
        {t(
          "更新履歴を取得できませんでした。サイドバーの「最新の状態に更新」から再度お試しください。",
          "Couldn't load recent updates. Try again with Refresh from GitHub in the sidebar.",
        )}
      </Note>
    );
  }
  const shown = filterByPeriod(commits, period, Date.now());
  const summary = summarizeProvenance(shown);
  const weeks = weeklyTrend(shown);
  const oldest = commits.length > 0 ? dayLabel(commits[commits.length - 1]!.date) : "";
  return (
    <div>
      <p className="vw-home-summary">
        {t(
          "取得済みの " + commits.length + " 件の更新から集計しています" + (oldest ? "（" + oldest + " 以降）。" : "。"),
          "Based on the " + commits.length + " updates loaded" + (oldest ? " (since " + oldest + ")." : "."),
        )}
        {commits.length >= 100 && !state.moreDone && (
          <>
            {" "}
            <button type="button" className="vw-home-link-button" disabled={state.moreLoading} onClick={() => void loadMore()}>
              {state.moreLoading ? t("読み込み中…", "Loading…") : t("さらに過去を取得（100件）", "Load 100 older updates")}
            </button>
          </>
        )}
      </p>
      {summary.total === 0 ? (
        <Note>{t("この期間の更新はありません。", "No updates in this period.")}</Note>
      ) : (
        <>
          <RatioBar summary={summary} />
          <WeeklyChart weeks={weeks} />
          <div className="vw-stats-columns">
            <Ranking
              title={t("書き手", "Writers")}
              items={summary.writers}
              empty={t("書き手の記録がありません", "No recorded writers")}
              label={(k) => (k === "human" ? t("人", "People") : k)}
            />
            <Ranking title={t("モデル", "Models")} items={summary.models} empty={t("モデルの記録がありません", "No recorded models")} />
            <Ranking title={t("経路", "Routes")} items={summary.vias} empty={t("経路の記録がありません", "No recorded routes")} label={viaLabel} />
          </div>
          <p className="vw-home-note">
            {t(
              "来歴は書き手の自己申告で、本人確認ではありません。記録の無い古い更新は「不明 / 未記録」とし、人にも AI にも含めていません。",
              "Provenance is self-reported, not verified. Older updates without a record are shown as Unknown and are not counted as people or AI.",
            )}
          </p>
        </>
      )}
    </div>
  );
}

const viaNames: Record<string, string> = { web: "web", app: "app", cli: "CLI", mcp: "MCP", "obsidian-sync": "Obsidian sync" };
const viaLabel = (key: string) => viaNames[key] ?? key;

function dayLabel(iso: string): string {
  const time = Date.parse(iso);
  return Number.isFinite(time) ? dayFormat.format(new Date(time)) : "";
}

function RatioBar({ summary }: { summary: Provenance }) {
  const parts: { cls: string; label: string; count: number }[] = [
    { cls: "vw-stats-human", label: t("人", "People"), count: summary.human },
    { cls: "vw-stats-ai", label: "AI", count: summary.ai },
    { cls: "vw-stats-unknown", label: t("不明 / 未記録", "Unknown / not recorded"), count: summary.unknown },
  ];
  const label = parts.map((p) => p.label + " " + percent(p.count / summary.total)).join(" / ");
  return (
    <div>
      <div className="vw-stats-bar" role="img" aria-label={label}>
        {parts.map((p) =>
          p.count > 0
            ? <span key={p.cls} className={p.cls} style={{ width: (p.count / summary.total) * 100 + "%" }} title={p.label + ": " + p.count} />
            : null
        )}
      </div>
      <ul className="vw-stats-legend">
        {parts.map((p) => (
          <li key={p.cls}>
            <span className={"vw-stats-swatch " + p.cls} aria-hidden="true" />
            <span>{p.label}</span>
            <span className="vw-growth-size">
              {t(p.count + "件", p.count + (p.count === 1 ? " update" : " updates"))}
              {t("・", " · ")}
              {percent(p.count / summary.total)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const W_HEIGHT = 64;

/** 週ごとの値を読み上げ・文字で使える形にする（例: 2026-12-28 の週: 人 3 / AI 5 / 不明 1） */
function weekLabel(w: WeekBucket): string {
  return t(
    w.start + " の週: 人 " + w.human + " / AI " + w.ai + " / 不明 " + w.unknown,
    "Week of " + w.start + ": people " + w.human + " / AI " + w.ai + " / unknown " + w.unknown,
  );
}

function WeeklyChart({ weeks }: { weeks: WeekBucket[] }) {
  if (weeks.length < 2) return null;
  const shown = weeks.slice(-26);
  const peak = Math.max(1, ...shown.map((w) => w.human + w.ai + w.unknown));
  const barW = 16;
  const gap = 4;
  const width = shown.length * (barW + gap);
  const summary = t("週ごとの更新の数（人・AI・不明）", "Updates per week (people, AI, unknown)");
  return (
    <div className="vw-home-graph-scroll">
      <svg className="vw-stats-weeks" viewBox={"0 0 " + width + " " + W_HEIGHT} width={width} height={W_HEIGHT} role="group" aria-label={summary}>
        {shown.map((w, i) => {
          let y = W_HEIGHT;
          const x = i * (barW + gap);
          const segs: [string, number][] = [["vw-stats-human", w.human], ["vw-stats-ai", w.ai], ["vw-stats-unknown", w.unknown]];
          return (
            <g key={w.start} role="img" aria-label={weekLabel(w)}>
              <title>{weekLabel(w)}</title>
              {segs.map(([cls, n]) => {
                if (n === 0) return null;
                const h = (n / peak) * (W_HEIGHT - 2);
                y -= h;
                return <rect key={cls} x={x} y={y} width={barW} height={h} rx={1} className={cls} />;
              })}
            </g>
          );
        })}
      </svg>
      <p className="vw-home-note">{summary + t("（直近26週まで）", " (last 26 weeks)")}</p>
      <details className="vw-timeline-settings">
        <summary>{t("週ごとの数を文字で見る", "Weekly numbers as text")}</summary>
        <ul className="vw-stats-week-list">
          {shown.map((w) => (
            <li key={w.start}>{weekLabel(w)}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function Ranking(
  { title, items, empty, label }: { title: string; items: RankedItem[]; empty: string; label?: (key: string) => string },
) {
  return (
    <div className="vw-stats-ranking">
      <h3>{title}</h3>
      {items.length === 0 ? (
        <p className="vw-home-note">{empty}</p>
      ) : (
        <ol>
          {items.slice(0, 8).map((item) => (
            <li key={item.key}>
              <span className="vw-stats-rank-name">{label ? label(item.key) : item.key}</span>
              <span className="vw-growth-size">
                {item.count}
                {t("件・", " · ")}
                {percent(item.share)}
              </span>
              <span className="vw-stats-rank-bar" aria-hidden="true">
                <span style={{ width: item.share * 100 + "%" }} />
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

// --- 記憶の健康診断 ---

function Health(
  { client, commits, growth, folds, exclude }: {
    client: Client;
    commits: TimelineCommit[] | null | undefined;
    growth: Growth | null | undefined;
    folds: readonly string[];
    exclude: boolean;
  },
) {
  const spots = useMemo(() => (commits ? hotspots(commits, folds, exclude, HEADLINE_NOTES) : undefined), [commits, folds, exclude]);
  const comp = useMemo(() => (growth ? composition(growth, folds) : undefined), [growth, folds]);
  return (
    <div className="vw-stats-columns">
      <div className="vw-stats-ranking">
        <h3>{t("よく更新されているノート", "Most-updated notes")}</h3>
        {!spots ? (
          <p className="vw-home-note">{commits === null ? t("取得できませんでした。", "Couldn't load.") : t("読み込み中…", "Loading…")}</p>
        ) : spots.items.length === 0 ? (
          <p className="vw-home-note">{t("更新されたノートの記録がまだありません。", "No updated notes recorded yet.")}</p>
        ) : (
          <ol>
            {spots.items.map((h) => {
              const name = h.path.replace(/\.md$/i, "");
              const last = formatDateSafe(h.last, dateFormat);
              return (
                <li key={h.path}>
                  <a
                    className="vw-stats-rank-name"
                    href={encodePageURI(name)}
                    onClick={(e) => {
                      e.preventDefault();
                      void client.navigate({ path: h.path as Path });
                    }}
                  >
                    {name}
                  </a>
                  <span className="vw-growth-size">
                    {t(
                      h.count + "回" + (last ? "・最終 " + last : ""),
                      h.count + (h.count === 1 ? " update" : " updates") + (last ? " · last " + last : ""),
                    )}
                  </span>
                </li>
              );
            })}
          </ol>
        )}
        {spots && (
          <p className="vw-home-note">
            {t(
              "触れたノートが分かる " + spots.commitsWithPaths + " / " + spots.commitsTotal + " 件の更新から数えています。",
              "Counted from " + spots.commitsWithPaths + " of " + spots.commitsTotal + " loaded updates whose notes are known.",
            )}
          </p>
        )}
      </div>
      <div className="vw-stats-ranking">
        <h3>{t("Vault の構成", "Vault makeup")}</h3>
        {!comp ? (
          <p className="vw-home-note">{growth === null ? t("取得できませんでした。", "Couldn't load.") : t("読み込み中…", "Loading…")}</p>
        ) : comp.totalNotes === 0 ? (
          <p className="vw-home-note">{t("まだノートがありません。", "No notes yet.")}</p>
        ) : (
          <>
            <p className="vw-home-summary">
              {t(
                "全体 " + notesCount(comp.totalNotes) + " のうち、一時・取り込みフォルダは " + notesCount(comp.foldedNotes) + "（" + percent(comp.foldedShare) + "）です。",
                "Of " + notesCount(comp.totalNotes) + ", temporary / import folders hold " + notesCount(comp.foldedNotes) + " (" + percent(comp.foldedShare) + ").",
              )}
            </p>
            <ol>
              {comp.folders.map((f) => (
                <li key={f.folder}>
                  <span className="vw-stats-rank-name">{folderName(f.folder)}</span>
                  <span className="vw-growth-size">
                    {notesCount(f.notes)}
                    {t("・", " · ")}
                    {percent(f.share)}
                    {f.folded ? t("・一時・取り込み", " · temporary / import") : ""}
                  </span>
                  <span className="vw-stats-rank-bar" aria-hidden="true">
                    <span style={{ width: f.share * 100 + "%" }} />
                  </span>
                </li>
              ))}
            </ol>
          </>
        )}
      </div>
    </div>
  );
}

