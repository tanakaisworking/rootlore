// vault-web: ホームの「最近の更新」（タイムライン）の純粋な部分。
// コミットのメッセージから、書き手（来歴 trailer）と触れたノートの一覧を読み、近い時間の同じ書き手のコミットを 1 つの塊にまとめる。
// 通信・画面は持たない（取得と保存は vault_web_home_cache.ts / vault_web_home.ts、描画は components/vault_web_home_view.tsx）。
// 来歴の規則（trailer の形）は worker/provenance.ts と同じ。値は書き手の自己申告で、認証ではない。

export type Via = "web" | "app" | "cli" | "mcp" | "obsidian-sync";

/** タイムラインの 1 コミット（保存・表示用の軽い形。patch もファイルの差分も持たない） */
export type TimelineCommit = {
  sha: string;
  /** メッセージの 1 行目 */
  title: string;
  /** 作者の日時（ISO）。無ければコミッターの日時 */
  date: string;
  /** コミッターの日時（ISO）。GitHub の since / until はこの日時で数えるので、「さらに表示」の続きの位置に使う */
  committed?: string;
  /** GitHub の作者名。来歴の無い古いコミットでは、これが書き手になる */
  author: string;
  via?: Via;
  actor?: string;
  model?: string;
  /** 触れたファイルのパス。Rootlore が書いたコミットの本文から読めたときだけ入る（無ければ開くまで分からない） */
  paths?: string[];
};

/** GitHub の /commits の 1 件のうち、使う部分 */
export type RawCommit = {
  sha: string;
  commit: {
    message: string;
    author?: { name?: string; date?: string } | null;
    committer?: { date?: string } | null;
  };
};

const VIAS: readonly Via[] = ["web", "app", "cli", "mcp", "obsidian-sync"];
const isVia = (v: unknown): v is Via => typeof v === "string" && (VIAS as readonly string[]).includes(v);
/** 1 コミットで残すパスの数（保存が大きくなりすぎないように） */
const MAX_PATHS = 300;
const MAX_PATH_LENGTH = 400;

const paragraphsOf = (message: string) => message.replace(/\r\n/g, "\n").trim().split(/\n{2,}/);

/** メッセージの最後の段落が Rootlore- の trailer だけのとき、その値。無ければ undefined */
export function parseTrailers(message: string): { via: Via; actor?: string; model?: string } | undefined {
  const paragraphs = paragraphsOf(message);
  const found: Record<string, string> = {};
  for (const line of paragraphs[paragraphs.length - 1]!.split("\n")) {
    const m = /^Rootlore-(Via|Actor|Model): (.*)$/.exec(line);
    if (!m || m[1]! in found) return undefined;
    found[m[1]!] = m[2]!.trim();
  }
  if (!isVia(found.Via)) return undefined;
  const result: { via: Via; actor?: string; model?: string } = { via: found.Via };
  if (found.Actor) result.actor = found.Actor;
  if (found.Model) result.model = found.Model;
  return result;
}

/**
 * Rootlore が書いたコミットの「見出し + 変更したパスの一覧（+ trailer）」の形から、パスの一覧を読む。
 * 来歴の trailer があるか、見出しが「Rootlore:」で始まるコミットだけ読む（外から push された本文は読まない）。読めなければ undefined
 */
/** パスらしい行か（文として書かれた説明を除く。ファイル名は空白を含んでよいが、文末が句点・疑問符などで終わる行は文とみなす） */
function looksLikePath(line: string): boolean {
  if (/[\0-\x1f]/.test(line)) return false;
  if (/[。！？!?]$/.test(line) || /[.:,;]$/.test(line)) return false;
  if (/^[-*#>] /.test(line)) return false;
  return true;
}

function parsePaths(message: string, hasTrailer: boolean): string[] | undefined {
  let paragraphs = paragraphsOf(message);
  if (hasTrailer) paragraphs = paragraphs.slice(0, -1);
  if (paragraphs.length !== 2) return undefined;
  // 通常の説明文の段落を、パスの一覧と読み違えない（trailer らしい行を含む段落は対象外）
  if (paragraphs[1]!.split("\n").some((l) => /^\s*Rootlore-/.test(l))) return undefined;
  if (!hasTrailer && !/^Rootlore:/.test(paragraphs[0]!)) return undefined;
  const lines = paragraphs[1]!.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0 || lines.some((l) => l.length > MAX_PATH_LENGTH || !looksLikePath(l))) return undefined;
  return lines.slice(0, MAX_PATHS);
}

export function toTimelineCommit(raw: RawCommit): TimelineCommit {
  const message = raw.commit.message ?? "";
  const trailers = parseTrailers(message);
  const paths = parsePaths(message, !!trailers);
  return {
    sha: raw.sha,
    title: message.split("\n")[0]!.trim(),
    date: raw.commit.author?.date ?? raw.commit.committer?.date ?? "",
    ...(raw.commit.committer?.date ? { committed: raw.commit.committer.date } : {}),
    author: raw.commit.author?.name ?? "",
    ...(trailers ?? {}),
    ...(paths ? { paths } : {}),
  };
}

/** 新しく取れたコミットを前回の一覧の前に足す（同じ SHA は 1 つだけ。新しい順のまま上限で切る） */
export function mergeTimeline(fresh: TimelineCommit[], prev: TimelineCommit[], limit: number): TimelineCommit[] {
  const seen = new Set<string>();
  const out: TimelineCommit[] = [];
  for (const c of [...fresh, ...prev]) {
    if (seen.has(c.sha)) continue;
    seen.add(c.sha);
    out.push(c);
    if (out.length >= limit) break;
  }
  return out;
}

// --- 書き手 ---

export type WriterKind = "human" | "ai" | "unknown";

/** 書き手の種別。来歴が無い・分からないものは人にも AI にも決めつけず「不明」にする */
export function writerKind(c: Pick<TimelineCommit, "via" | "actor">): WriterKind {
  if (!c.via) return "unknown";
  if (c.actor === "human") return "human";
  if (c.via === "mcp" || (c.actor && c.actor !== "human")) return "ai";
  return "unknown";
}

/** 束ねるときの書き手のキー（経路 + 書き手 + モデル。来歴が無ければ作者名で代用） */
export function writerKey(c: TimelineCommit): string {
  return c.via ? `${c.via}|${c.actor ?? ''}|${c.model ?? ''}` : `author|${c.author}`;
}

const VIA_LABEL: Record<Via, string> = { web: "web", app: "app", cli: "CLI", mcp: "MCP", "obsidian-sync": "Obsidian sync" };

/** 来歴バッジの文字（例: 「web」「MCP · claude-code · claude-opus-5-6」）。来歴が無ければ undefined（飾りを出さない） */
export function badgeLabel(c: Pick<TimelineCommit, "via" | "actor" | "model">): string | undefined {
  if (!c.via) return undefined;
  const parts: string[] = [VIA_LABEL[c.via]];
  if (c.actor && c.actor !== "human") parts.push(c.actor);
  if (c.model) parts.push(c.model);
  return parts.join(" · ");
}

export type WriterFilter = "all" | "human" | "ai";

export function matchesWriter(c: Pick<TimelineCommit, "via" | "actor">, filter: WriterFilter): boolean {
  return filter === "all" || writerKind(c) === filter;
}

// --- 束ね ---

export type SessionGroup = {
  /** 先頭（最も新しい）コミットの SHA */
  id: string;
  /** 新しい順 */
  commits: TimelineCommit[];
  author: string;
  via?: Via;
  actor?: string;
  model?: string;
  /** 新しい方の端と古い方の端（ミリ秒） */
  newest: number;
  oldest: number;
  /** パスの分かるコミットで触れたパス（重複なし）。1 件も分からなければ undefined */
  paths?: string[];
  /** 触れたノート（.md）の数。パスが分からなければ undefined */
  notes?: number;
};

export const DEFAULT_GAP_MINUTES = 10;
export const MAX_SESSION_HOURS = 24;

const isNote = (path: string) => /\.md$/i.test(path);

/**
 * 新しい順のコミットを、同じ書き手で隣との間隔が gapMinutes 以内のものごとに 1 つの塊にする（鎖状に延びる）。
 * 塊全体の長さは 24 時間まで。順序は入力のまま
 */
export function groupSessions(
  commits: TimelineCommit[],
  { gapMinutes = DEFAULT_GAP_MINUTES }: { gapMinutes?: number } = {},
): SessionGroup[] {
  const gap = gapMinutes * 60_000;
  const limit = MAX_SESSION_HOURS * 3_600_000;
  const groups: SessionGroup[] = [];
  let current: SessionGroup | undefined;
  for (const c of commits) {
    const time = Date.parse(c.date);
    const last = current?.commits[current.commits.length - 1];
    if (
      current &&
      last &&
      writerKey(last) === writerKey(c) &&
      Number.isFinite(time) &&
      Math.abs(Date.parse(last.date) - time) <= gap &&
      current.newest - time <= limit
    ) {
      current.commits.push(c);
      current.oldest = Math.min(current.oldest, time);
      continue;
    }
    current = {
      id: c.sha,
      commits: [c],
      author: c.author,
      ...(c.via ? { via: c.via } : {}),
      ...(c.actor ? { actor: c.actor } : {}),
      ...(c.model ? { model: c.model } : {}),
      newest: Number.isFinite(time) ? time : 0,
      oldest: Number.isFinite(time) ? time : 0,
    };
    groups.push(current);
  }
  for (const g of groups) {
    const known = g.commits.filter((c) => c.paths);
    if (known.length === 0) continue;
    g.paths = [...new Set(known.flatMap((c) => c.paths!))];
    g.notes = g.paths.filter(isNote).length;
  }
  return groups;
}

// --- 畳む ---

/** 既定で 1 行に畳むフォルダ（先頭一致、大文字小文字を区別しない）。利用者ごとのフォルダ名は入れない */
export const DEFAULT_FOLD_FOLDERS: readonly string[] = ["tmp", "inbox", "Clippings", "attachments", ".obsidian"];
/** 1 つの塊でこの数のノートに触れたら、取り込みとみなして畳む */
export const BULK_NOTES = 20;

/** 入力のフォルダ名を整える（前後の空白・先頭と末尾の / を除く。空は捨てる。重複は 1 つ） */
export function cleanFolders(folders: readonly string[]): string[] {
  const out: string[] = [];
  for (const f of folders) {
    const name = f.trim().replace(/^\/+|\/+$/g, "");
    if (name && !out.some((o) => o.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  return out;
}

export function inFoldFolder(path: string, folders: readonly string[]): boolean {
  const lower = path.toLowerCase();
  return folders.some((f) => lower.startsWith(f.toLowerCase() + "/"));
}

/** 塊を 1 行に畳むか。すべてのパスが畳むフォルダの中、または触れたノートが多い塊。パスが分からない塊は畳まない */
export function shouldFold(group: Pick<SessionGroup, "paths" | "notes">, folders: readonly string[]): boolean {
  if (!group.paths || group.paths.length === 0) return false;
  if ((group.notes ?? 0) >= BULK_NOTES) return true;
  return group.paths.every((p) => inFoldFolder(p, folders));
}

// --- 日付（ヒートマップの日。UTC） ---

/** YYYY-MM-DD（UTC の日）を、GitHub の since / until にする。日付でなければ undefined */
export function dayRange(day: string): { since: string; until: string } | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return undefined;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.toISOString().slice(0, 10) !== day) return undefined;
  return { since: day + "T00:00:00Z", until: day + "T23:59:59Z" };
}

// --- 端末ごとの設定（localStorage。リポジトリ別。リポジトリの中には何も書かない） ---

export type TimelinePrefs = { folders: string[]; badges: boolean };

export const defaultPrefs = (): TimelinePrefs => ({ folders: [...DEFAULT_FOLD_FOLDERS], badges: true });

export const prefsKey = (repo: { owner: string; repo: string }) =>
  "silverbullet.vw-timeline:" + repo.owner + "/" + repo.repo;

export function readPrefs(
  storage: Pick<Storage, "getItem"> | undefined,
  repo: { owner: string; repo: string },
): TimelinePrefs {
  try {
    const raw = storage?.getItem(prefsKey(repo));
    if (!raw) return defaultPrefs();
    const p = JSON.parse(raw) as Partial<TimelinePrefs>;
    return {
      folders: Array.isArray(p.folders)
        ? cleanFolders(p.folders.filter((f): f is string => typeof f === "string"))
        : [...DEFAULT_FOLD_FOLDERS],
      badges: typeof p.badges === "boolean" ? p.badges : true,
    };
  } catch {
    return defaultPrefs();
  }
}

export function writePrefs(
  storage: Pick<Storage, "setItem"> | undefined,
  repo: { owner: string; repo: string },
  prefs: TimelinePrefs,
): void {
  try {
    storage?.setItem(prefsKey(repo), JSON.stringify(prefs));
  } catch {
    // 保存できなくても、開いている間は反映される
  }
}

