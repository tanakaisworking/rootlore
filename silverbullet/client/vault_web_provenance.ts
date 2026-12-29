// vault-web: ノート画面の「編集履歴」。開いているノートの、直近の変更（日時・経路・書き手・モデル・見出し）を右のパネルに出す。
// ノートを開いたときには取らない。ボタンを押したときだけ、GitHub の history(path:) を Worker（または Desktop のローカルの口）の
// /api/gh/graphql から1回取る（query は Worker が組み立てる。worker/proxy.ts の historyGraphQL）。
// 経路・書き手・モデルは、書き込んだ側が申告した値（コミットの Rootlore-Via・Actor・Model。worker/provenance.ts）で、確かめたものではない。
// trailer の無い古いコミットは、author の名前と日時だけ。history(path:) は名前の変更を追わないので、移したノートの履歴は移したあとから。

import type { Client } from "./client.ts";
import type { CommandHook } from "./plugos/hooks/command.ts";
import { type HistoryEntry, parseHistory } from "../../worker/history.ts";
import { githubApiFetch } from "./vault_web_fetch.ts";
import { historyUrlFor } from "./vault_web_edit.ts";
import { language, t } from "./vault_web_i18n.ts";

export const editHistoryCommand = "Vault: Edit history";
/** パネルに出す件数（Worker の上限は 20） */
export const PANEL_ENTRIES = 10;

export type PanelState =
  | { status: "closed" }
  | { status: "loading"; path: string }
  | { status: "ready"; path: string; entries: HistoryEntry[] }
  | { status: "error"; path: string; reason: "login" | "limit" | "failed" };

type FetchApi = typeof githubApiFetch;

export class ProvenancePanel {
  state: PanelState = { status: "closed" };
  private listeners = new Set<() => void>();
  /** 古い応答が新しい表示を上書きしないための番号 */
  private ticket = 0;

  constructor(
    private readonly client: Pick<Client, "bootConfig">,
    private readonly fetchApi: FetchApi = githubApiFetch,
    private readonly apiBase: () => string = () => document.baseURI.replace(/\/*$/, "") + "/api/gh",
  ) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private set(state: PanelState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  close(): void {
    this.ticket++;
    if (this.state.status !== "closed") this.set({ status: "closed" });
  }

  /** 開いて、履歴を取る。もう一度押したら閉じる */
  toggle(path: string): Promise<void> {
    if (this.state.status !== "closed" && this.state.path === path) {
      this.close();
      return Promise.resolve();
    }
    return this.open(path);
  }

  async open(path: string): Promise<void> {
    const repo = (this.client.bootConfig as { githubRepo?: { owner: string; repo: string; branch: string } | null }).githubRepo;
    const ticket = ++this.ticket;
    if (!repo) return this.close();
    this.set({ status: "loading", path });
    const settle = (state: PanelState) => {
      if (ticket === this.ticket) this.set(state);
    };
    try {
      const res = await this.fetchApi(
        this.apiBase(),
        "/graphql",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path, branch: repo.branch, first: PANEL_ENTRIES }),
        },
        { redirectToLogin: false },
      );
      if (res.status === 401) return settle({ status: "error", path, reason: "login" });
      if (!res.ok) return settle({ status: "error", path, reason: res.status === 403 || res.status === 429 ? "limit" : "failed" });
      const body = await res.json();
      if ((body as { errors?: { type?: string }[] }).errors?.some((e) => e.type === "RATE_LIMITED")) {
        return settle({ status: "error", path, reason: "limit" });
      }
      const entries = parseHistory(body);
      settle(entries ? { status: "ready", path, entries } : { status: "error", path, reason: "failed" });
    } catch {
      settle({ status: "error", path, reason: "failed" });
    }
  }
}

const instances = new WeakMap<object, ProvenancePanel>();

export function provenancePanel(client: Client): ProvenancePanel {
  let panel = instances.get(client);
  if (!panel) {
    panel = new ProvenancePanel(client);
    instances.set(client, panel);
  }
  return panel;
}

/** 経路の名前 */
export function viaLabel(via: string): string {
  switch (via) {
    case "web":
      return t("Web 版", "Web");
    case "app":
      return t("デスクトップアプリ", "Desktop app");
    case "cli":
      return "CLI";
    case "mcp":
      return "MCP";
    case "obsidian-sync":
      return t("Obsidian 同期", "Obsidian sync");
    default:
      return via;
  }
}

/** 書き手の名前。申告が無い古いコミットは、GitHub 上の author の名前 */
export function whoLabel(entry: HistoryEntry): string | undefined {
  if (entry.actor === "human") return t("人", "A person");
  return entry.actor ?? entry.author;
}

/** 日時。ブラウザの言語・時間帯で、日付と時刻 */
export function whenLabel(date: string, locale: string = language): string {
  const time = new Date(date);
  if (Number.isNaN(time.getTime())) return date;
  return new Intl.DateTimeFormat(locale === "ja" ? "ja-JP" : "en-US", { dateStyle: "medium", timeStyle: "short" }).format(time);
}

/** ノートの履歴を見られるページか（GitHub のリポジトリにあるノート。履歴の GitHub への入口と同じ条件） */
export function canShowEditHistory(client: Pick<Client, "bootConfig" | "currentPath" | "currentPageMeta">): boolean {
  const repo = client.bootConfig.githubRepo;
  return !!repo && !!historyUrlFor(repo, client.currentPath(), client.currentPageMeta()?.lastModified);
}

export function registerProvenance(client: Client, hook: CommandHook): void {
  if (!client.bootConfig.githubRepo) return;
  const panel = provenancePanel(client);
  hook.registerCommand({
    name: editHistoryCommand,
    run: async () => {
      if (!canShowEditHistory(client)) {
        client.ui.flashNotification(
          t(
            "このページには編集履歴がありません。見られるのは、リポジトリ内のノートのみです。",
            "This page has no edit history. Only notes in the repository have one.",
          ),
          "error",
        );
        return;
      }
      await panel.toggle(client.currentPath());
    },
  });
}
