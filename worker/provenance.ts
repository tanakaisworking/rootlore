// 来歴（誰が・どのモデルが・どの経路で書いたか）。コミットメッセージ末尾の Git trailer として残す（ノートの本文・frontmatter には触れない）。
//
//   Rootlore-Via: web | app | cli | mcp | obsidian-sync
//   Rootlore-Actor: human、またはクライアント・ボットの名前
//   Rootlore-Model: モデル ID
//
// 値は書き手の自己申告で、認証ではない（トークンを持つ人はどのみち何でも書ける）。読む側は「報告された」手がかりとして扱う。
// 送られてきた値は検証して組み立て直す。不正な actor・model は捨てるだけで、保存は失敗させない。
// 同じ規則の Rust 版は cli/src/provenance.rs と desktop/src-tauri/src/direct_write.rs。ケース表は docs/provenance_cases.txt（3者が読む）。

export type Via = "web" | "app" | "cli" | "mcp" | "obsidian-sync";
export type Provenance = { via: Via; actor?: string; model?: string };

/** actor・model の長さの上限（Unicode のコードポイント数） */
export const MAX_NAME = 64;

const VIAS: readonly Via[] = ["web", "app", "cli", "mcp", "obsidian-sync"];
/** 画面・アプリ・同期が付ける経路。書き手は人と決まっているので、actor は常に human にする */
const HUMAN_VIAS: readonly Via[] = ["web", "app", "obsidian-sync"];
const MODEL = /^[A-Za-z0-9 ._:@/+()-]+$/;
// 使えない文字。制御文字（Cc）、書式文字（Cf。双方向制御 U+202E、ゼロ幅 U+200B–200F、BOM U+FEFF など）、
// 行・段落の区切り（Zl・Zp）、対にならないサロゲート（Cs）。前後の空白を除く前の値で調べる
// （JavaScript の trim は U+FEFF も除くが Rust は除かないので、除いたあとで調べると 3 実装で結果が割れる）
const FORBIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;

export const isVia = (value: unknown): value is Via => typeof value === "string" && (VIAS as readonly string[]).includes(value);

/** actor。前後の空白を除いた、使えない文字（FORBIDDEN）のない UTF-8（日本語の名前も通す）。不正なら undefined */
export function cleanActor(value: unknown): string | undefined {
  if (typeof value !== "string" || FORBIDDEN.test(value)) return undefined;
  const text = value.trim();
  if (text.length === 0 || Array.from(text).length > MAX_NAME) return undefined;
  return text;
}

/** model。ASCII の [A-Za-z0-9 ._:@/+()-] だけ。不正なら undefined */
export function cleanModel(value: unknown): string | undefined {
  if (typeof value !== "string" || FORBIDDEN.test(value)) return undefined;
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_NAME || !MODEL.test(text)) return undefined;
  return text;
}

/**
 * 人が決めたものではない名前（OAuth に登録された AI アプリの名前など）から、actor を作る。
 * 制御文字を取り除き、長ければ 64 文字で切る。何も残らなければ undefined
 */
export function actorFromClientName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return cleanActor(Array.from(value.replace(new RegExp(FORBIDDEN.source, "gu"), " ").trim()).slice(0, MAX_NAME).join(""));
}

/**
 * 送られてきた provenance を確かめる。via が許可外なら undefined（trailer は付けない）。
 * mcp は Worker の MCP の口（notes.ts）だけが付けるので、リクエスト本文からは受けない（allowMcp: false）
 */
export function parseProvenance(input: unknown, { allowMcp = false }: { allowMcp?: boolean } = {}): Provenance | undefined {
  if (!input || typeof input !== "object") return undefined;
  const { via, actor, model } = input as Record<string, unknown>;
  if (!isVia(via) || (via === "mcp" && !allowMcp)) return undefined;
  const result: Provenance = { via };
  const human = HUMAN_VIAS.includes(via);
  const name = human ? "human" : cleanActor(actor);
  if (name) result.actor = name;
  // 画面・アプリ・同期にモデルは無い
  const modelId = human ? undefined : cleanModel(model);
  if (modelId) result.model = modelId;
  return result;
}

/** trailer の行（Via → Actor → Model の順。値があるものだけ） */
export function trailerLines(provenance: Provenance): string[] {
  const lines = [`Rootlore-Via: ${provenance.via}`];
  if (provenance.actor) lines.push(`Rootlore-Actor: ${provenance.actor}`);
  if (provenance.model) lines.push(`Rootlore-Model: ${provenance.model}`);
  return lines;
}

/** メッセージの末尾に、空行を挟んで trailer を足す。provenance が無ければそのまま返す */
export function withTrailers(message: string, provenance: Provenance | undefined): string {
  if (!provenance) return message;
  return `${message.replace(/\s+$/, "")}\n\n${trailerLines(provenance).join("\n")}`;
}

/** コミットのメッセージから来歴を読む（最後の段落が Rootlore- の trailer だけのとき）。無ければ undefined */
export function parseTrailers(message: string): Provenance | undefined {
  const paragraphs = message.replace(/\r\n/g, "\n").trimEnd().split(/\n{2,}/);
  const found: Record<string, string> = {};
  for (const line of paragraphs[paragraphs.length - 1]!.split("\n")) {
    const match = /^Rootlore-(Via|Actor|Model): (.*)$/.exec(line);
    if (!match || match[1]! in found) return undefined;
    found[match[1]!] = match[2]!;
  }
  if (!isVia(found.Via)) return undefined;
  const result: Provenance = { via: found.Via };
  const actor = cleanActor(found.Actor);
  const model = cleanModel(found.Model);
  if (actor) result.actor = actor;
  if (model) result.model = model;
  return result;
}
