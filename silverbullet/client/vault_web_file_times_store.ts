// vault-web: サイドバーのファイル名の横に出す最終変更時刻の置き場所と、遅延取得。
// - 時刻はメモリに持つ（リポジトリ・ブランチごとに1つ）。全ファイルは一括で取らない
// - 通信なしで入るもの: サイドバーの「最新」のコミット一覧、ホームの履歴、この画面での保存・復元（seed）。時刻は新しいほうだけ残す
// - 展開されて描かれた行（長い一覧は画面の近くの200行ずつ）が want() で頼んだものだけ、未知のものを 150ms まとめて、50件ずつ /api/gh/graphql（datesGraphQL）で取る
//   取得中・取れなかったものは重ねて頼まない。閉じたフォルダの行は描かれないので、頼まれない。1つのリポジトリで送る数には上限がある（MAX_REQUESTS_PER_SESSION）
// - ログイン切れ・利用上限・通信の失敗で止まったときは、頼まれた分を持ったまま待ち、終わったら自動で取り直す（続けて3回止まったら諦める）
// - 先頭のコミットが変わったら、変わったファイルだけ入れ替える（たどれないときだけ取得済みを捨てる）。同じ先頭なら取り直さない
// - 失敗してもファイル一覧は動かす。ログイン切れ・利用上限は黙って待ち、それ以外の異常は報告する（ファイル名は含めない）
// 純ロジックは vault_web_file_times.ts

import { githubApiFetch } from "./vault_web_fetch.ts";
import { reportException } from "./vault_web_error_reports.ts";
import type { RecentCommit, RecentEntry } from "./vault_web_recent.ts";
import {
  changesSince,
  chunkPaths,
  datesRequestBody,
  parseDatesResponse,
  planFetch,
  validTime,
} from "./vault_web_file_times.ts";

type Fetch = typeof githubApiFetch;

export type FileTimesConfig = { apiBase: string; owner: string; repo: string; branch: string };

/** まとめるまでの待ち。展開した直後の行が一斉に頼むのを1回にする */
const DEBOUNCE_MS = 150;
/** ログイン切れ・通信の失敗のあとに、頼み直さない時間 */
const PAUSE_MS = 60_000;
/** 利用上限のあと */
const LIMIT_PAUSE_MS = 5 * 60_000;
/** 続けて止まっても頼み直す回数。それを超えたら、あとから描かれた行が頼むまで待つ */
const MAX_PAUSES = 3;
/** 1つのリポジトリで続けて送る問い合わせの上限（50件ずつ。5000ファイル分）。「すべて展開」でも撃ち続けない */
const MAX_REQUESTS_PER_SESSION = 100;
/** 「3分」を進める間隔 */
const TICK_MS = 60_000;

class DatesHttpError extends Error {
  constructor(status: number) {
    super(`file times: HTTP ${status}`);
  }
}

export type StoreDeps = {
  fetchApi?: Fetch;
  now?: () => number;
  report?: (e: unknown) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
};

export class FileTimeStore {
  private config: FileTimesConfig | undefined;
  private enabledFlag = true;
  private times = new Map<string, number>();
  private wanted = new Set<string>();
  private inflight = new Set<string>();
  /** 履歴が無い・取れなかったもの（先頭が変わるまで頼み直さない） */
  private skipped = new Set<string>();
  private head: string | undefined;
  private pausedUntil = 0;
  private flushTimer: unknown;
  private flushing = false;
  private listeners = new Map<string, Set<() => void>>();
  private tickTimer: unknown;
  private generation = 0;
  /** この読み込みで送った問い合わせの数（リポジトリを切り替えるまで） */
  private requests = 0;
  /** 続けて止まった回数。取れたら 0 に戻る */
  private pauseStreak = 0;
  private readonly fetchApi: Fetch;
  readonly now: () => number;
  private readonly report: (e: unknown) => void;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (id: unknown) => void;

  constructor(deps: StoreDeps = {}) {
    this.fetchApi = deps.fetchApi ?? githubApiFetch;
    this.now = deps.now ?? Date.now;
    this.report = deps.report ?? reportException;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  }

  get enabled(): boolean {
    return this.enabledFlag;
  }

  /** 設定の切り替え。オフにしたら頼みも通信も止める */
  setEnabled(on: boolean): void {
    if (on === this.enabledFlag) return;
    this.enabledFlag = on;
    if (!on) this.cancelPending();
    this.notifyAll();
  }

  /** どのリポジトリか。変わったら、時刻も頼みも全部捨てる */
  configure(config: FileTimesConfig): void {
    const same =
      this.config &&
      this.config.owner === config.owner &&
      this.config.repo === config.repo &&
      this.config.branch === config.branch &&
      this.config.apiBase === config.apiBase;
    if (same) return;
    this.config = config;
    this.reset();
  }

  private reset(): void {
    this.cancelPending();
    this.generation++;
    this.times.clear();
    this.skipped.clear();
    this.head = undefined;
    this.pausedUntil = 0;
    this.requests = 0;
    this.pauseStreak = 0;
    this.notifyAll();
  }

  private cancelPending(): void {
    this.wanted.clear();
    if (this.flushTimer !== undefined) this.clearTimer(this.flushTimer);
    this.flushTimer = undefined;
  }

  get(path: string): number | undefined {
    return this.times.get(path);
  }

  subscribe(path: string, listener: () => void): () => void {
    let set = this.listeners.get(path);
    if (!set) this.listeners.set(path, (set = new Set()));
    set.add(listener);
    this.startTick();
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(path);
      if (this.listeners.size === 0) this.stopTick();
    };
  }

  private notify(path: string): void {
    for (const listener of this.listeners.get(path) ?? []) listener();
  }

  private notifyAll(): void {
    for (const set of [...this.listeners.values()]) for (const listener of [...set]) listener();
  }

  private startTick(): void {
    if (this.tickTimer !== undefined) return;
    const loop = () => {
      this.tickTimer = this.setTimer(() => {
        this.notifyAll();
        loop();
      }, TICK_MS);
    };
    loop();
  }

  private stopTick(): void {
    if (this.tickTimer !== undefined) this.clearTimer(this.tickTimer);
    this.tickTimer = undefined;
  }

  /** 通信なしで分かった時刻を入れる。すでにあるものより新しいときだけ */
  seed(entries: Iterable<{ path: string; time: number }>): void {
    for (const { path, time } of entries) {
      if (!validTime(time)) continue;
      const known = this.times.get(path);
      if (known !== undefined && known >= time) continue;
      this.times.set(path, time);
      this.skipped.delete(path);
      this.notify(path);
    }
  }

  /**
   * サイドバーの「最新」のコミット（新しい順、詳細つき）を受け取る。
   * done は読み込みが終わっているとき。途中の一覧では先頭の判定はせず、時刻を入れるだけ
   */
  applyCommits(commits: RecentCommit[], done: boolean, entries: RecentEntry[]): void {
    if (done && commits.length > 0) {
      const change = changesSince(commits, this.head);
      if (change.kind === "unknown" && this.head !== undefined) {
        // 取得済みの時刻は信用できない。捨てて、描かれている行に取り直させる
        this.cancelPending();
        this.generation++;
        this.times.clear();
        this.skipped.clear();
        this.notifyAll();
      } else if (change.kind === "changed") {
        for (const entry of change.entries) this.skipped.delete(entry.path);
        this.seed(change.entries);
      }
      this.head = commits[0]!.sha;
    }
    this.seed(entries);
  }

  /** 描かれた行が、時刻を頼む。未知のものだけ、まとめて取る */
  want(path: string): void {
    if (!this.enabledFlag || !this.config) return;
    if (this.times.has(path) || this.inflight.has(path) || this.skipped.has(path)) return;
    this.wanted.add(path);
    this.schedule();
  }

  /**
   * 頼まれたものがあれば、取りに行く予約を1つだけ入れる。一時停止の間は、終わる時刻まで待つ
   * （止まった間の分は捨てず、終わったら自動で取る）
   */
  private schedule(): void {
    if (!this.enabledFlag || !this.config || this.wanted.size === 0) return;
    if (this.flushTimer !== undefined || this.flushing) return;
    const wait = Math.max(DEBOUNCE_MS, this.pausedUntil - this.now());
    this.flushTimer = this.setTimer(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, wait);
  }

  /** テスト用: 待たずに今すぐ取る */
  async flush(): Promise<void> {
    if (this.flushing) return;
    const config = this.config;
    if (!config || !this.enabledFlag) return;
    this.flushing = true;
    const generation = this.generation;
    try {
      while (this.wanted.size > 0) {
        // 一時停止の間は、頼まれた分を持ったまま止まる（finally の予約が、終わったあとに取り直す）
        if (this.now() < this.pausedUntil) return;
        const batch = planFetch(this.wanted, (p) => this.times.has(p) || this.inflight.has(p) || this.skipped.has(p));
        this.wanted.clear();
        const chunks = chunkPaths(batch);
        for (let i = 0; i < chunks.length; i++) {
          if (generation !== this.generation || !this.enabledFlag) return;
          // 全部を展開した大きな Vault でも、1回の表示で続けて撃てる数に上限を置く（超えた行は空のまま）
          if (this.requests >= MAX_REQUESTS_PER_SESSION) return;
          this.requests++;
          const outcome = await this.fetchChunk(config, chunks[i]!, generation);
          if (outcome === "stale") return;
          if (outcome === "pause") {
            this.pauseStreak++;
            // 続けて止まるときは諦める（あとから描かれた行が頼めば、また1回試す）
            if (this.pauseStreak < MAX_PAUSES) {
              for (const rest of chunks.slice(i)) for (const p of rest) this.wanted.add(p);
            }
            return;
          }
          if (outcome === "ok") this.pauseStreak = 0;
        }
      }
    } finally {
      this.flushing = false;
      if (generation === this.generation) this.schedule();
    }
  }

  private async fetchChunk(
    config: FileTimesConfig,
    paths: string[],
    generation: number,
  ): Promise<"ok" | "pause" | "drop" | "stale"> {
    for (const p of paths) this.inflight.add(p);
    try {
      const res = await this.fetchApi(
        config.apiBase,
        "/graphql",
        { method: "POST", headers: { "Content-Type": "application/json" }, body: datesRequestBody(paths, config.branch) },
        { redirectToLogin: false },
      );
      if (generation !== this.generation) return "stale";
      // ログイン切れ・利用上限は黙って待ち、終わったら同じものを取り直す
      if (res.status === 401) {
        this.pausedUntil = this.now() + PAUSE_MS;
        return "pause";
      }
      if (res.status === 403 || res.status === 429) {
        this.pausedUntil = this.now() + LIMIT_PAUSE_MS;
        return "pause";
      }
      if (!res.ok) throw new DatesHttpError(res.status);
      const result = parseDatesResponse(await res.json(), paths);
      if (generation !== this.generation) return "stale";
      if (result.kind === "limit") {
        this.pausedUntil = this.now() + LIMIT_PAUSE_MS;
        return "pause";
      }
      if (result.kind === "failed") {
        this.pausedUntil = this.now() + PAUSE_MS;
        this.report(new Error("file times: unexpected GraphQL answer"));
        for (const p of paths) this.skipped.add(p);
        return "drop";
      }
      this.seed([...result.times].map(([path, time]) => ({ path, time })));
      for (const p of result.missing) this.skipped.add(p);
      return "ok";
    } catch (e) {
      if (generation !== this.generation) return "stale";
      this.pausedUntil = this.now() + PAUSE_MS;
      // 通信そのものの失敗（オフラインなど）は報告せず、終わったら取り直す。GitHub や Worker の異常は送り、同じものは頼み直さない
      if (e instanceof TypeError) return "pause";
      for (const p of paths) this.skipped.add(p);
      this.report(e);
      return "drop";
    } finally {
      for (const p of paths) this.inflight.delete(p);
    }
  }
}

/** 画面で共有する1つ */
export const fileTimes = new FileTimeStore();

