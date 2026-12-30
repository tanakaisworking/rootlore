// vault-web: サイドバーのファイル名の横に出す最終変更時刻の置き場所と、遅延取得。
// - 時刻はメモリに持つ（リポジトリ・ブランチごとに1つ）。全ファイルは一括で取らない
// - 通信なしで入るもの: サイドバーの「最新」のコミット一覧、ホームの履歴、この画面での保存・復元（seed）。時刻は新しいほうだけ残す
// - 見えている行（描かれた行）が want() で頼んだものだけ、未知のものを 150ms まとめて、50件ずつ /api/gh/graphql（datesGraphQL）で取る
//   取得中・取れなかったものは重ねて頼まない。閉じたフォルダの行は描かれないので、頼まれない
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

  /** この画面で保存・復元した直後 */
  record(path: string, time = this.now()): void {
    this.seed([{ path, time }]);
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
    if (this.flushTimer === undefined && !this.flushing) {
      this.flushTimer = this.setTimer(() => {
        this.flushTimer = undefined;
        void this.flush();
      }, DEBOUNCE_MS);
    }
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
        if (this.now() < this.pausedUntil) {
          this.wanted.clear();
          return;
        }
        const batch = planFetch(this.wanted, (p) => this.times.has(p) || this.inflight.has(p) || this.skipped.has(p));
        this.wanted.clear();
        for (const paths of chunkPaths(batch)) {
          if (generation !== this.generation || !this.enabledFlag) return;
          await this.fetchChunk(config, paths, generation);
          if (this.now() < this.pausedUntil) return;
        }
      }
    } finally {
      this.flushing = false;
      // 取っている間に頼まれた分
      if (this.wanted.size > 0 && this.flushTimer === undefined && this.enabledFlag) {
        this.flushTimer = this.setTimer(() => {
          this.flushTimer = undefined;
          void this.flush();
        }, DEBOUNCE_MS);
      }
    }
  }

  private async fetchChunk(config: FileTimesConfig, paths: string[], generation: number): Promise<void> {
    for (const p of paths) this.inflight.add(p);
    try {
      const res = await this.fetchApi(
        config.apiBase,
        "/graphql",
        { method: "POST", headers: { "Content-Type": "application/json" }, body: datesRequestBody(paths, config.branch) },
        { redirectToLogin: false },
      );
      if (generation !== this.generation) return;
      if (res.status === 401) {
        this.pausedUntil = this.now() + PAUSE_MS;
        return;
      }
      if (res.status === 403 || res.status === 429) {
        this.pausedUntil = this.now() + LIMIT_PAUSE_MS;
        return;
      }
      if (!res.ok) throw new DatesHttpError(res.status);
      const result = parseDatesResponse(await res.json(), paths);
      if (generation !== this.generation) return;
      if (result.kind === "limit") {
        this.pausedUntil = this.now() + LIMIT_PAUSE_MS;
      } else if (result.kind === "failed") {
        this.pausedUntil = this.now() + PAUSE_MS;
        this.report(new Error("file times: unexpected GraphQL answer"));
        for (const p of paths) this.skipped.add(p);
      } else {
        this.seed([...result.times].map(([path, time]) => ({ path, time })));
        for (const p of result.missing) this.skipped.add(p);
      }
    } catch (e) {
      if (generation !== this.generation) return;
      this.pausedUntil = this.now() + PAUSE_MS;
      // 通信そのものの失敗（オフラインなど）は報告せず、あとの行が頼んだときにやり直す。GitHub や Worker の異常は送り、同じものは頼み直さない
      if (!(e instanceof TypeError)) {
        for (const p of paths) this.skipped.add(p);
        this.report(e);
      }
    } finally {
      for (const p of paths) this.inflight.delete(p);
    }
  }
}

/** 画面で共有する1つ */
export const fileTimes = new FileTimeStore();

