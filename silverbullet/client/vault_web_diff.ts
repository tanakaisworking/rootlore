// vault-web: コミットの差分（GitHub の files[].patch。unified diff）の純粋な部分。
// patch を行ごとに読み、追加・削除・前後の行に分け、長いものは一定の行数で畳む。通信と画面は持たない。
// ノートの「編集履歴」パネル（vault_web_provenance.ts）とホームのタイムライン（vault_web_home.ts）が同じ部品を使う。
// 画面の部品は components/vault_web_diff.tsx。

/** GitHub の /commits/{sha} の files[] の 1 件のうち、使う部分 */
export type CommitFile = {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  previous_filename?: string;
  /** そのファイルの blob SHA（このコミットの時点） */
  sha?: string;
  /** unified diff。大きすぎる・バイナリなどのときは GitHub が省くので無い */
  patch?: string;
};

export type DiffLine = {
  kind: "add" | "del" | "ctx";
  text: string;
  /** 変更前・変更後の行番号 */
  oldNo?: number;
  newNo?: number;
};
export type DiffHunk = {
  /** 変更後の先頭の行番号。読めなければ undefined */
  newStart?: number;
  lines: DiffLine[];
};

/** 一度に出す行数の上限。これを超えたら畳み、「すべて表示」で広げる */
export const MAX_DIFF_LINES = 150;

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** GitHub の files[] の 1 件を、使う項目だけに整える（patch は捨てずに持つ） */
export function toCommitFile(f: Partial<CommitFile>): CommitFile {
  return {
    filename: String(f.filename ?? ""),
    status: String(f.status ?? ""),
    additions: Number(f.additions ?? 0),
    deletions: Number(f.deletions ?? 0),
    ...(f.previous_filename ? { previous_filename: f.previous_filename } : {}),
    ...(typeof f.sha === "string" ? { sha: f.sha } : {}),
    ...(typeof f.patch === "string" ? { patch: f.patch } : {}),
  };
}

/** unified diff を、変更のまとまり（hunk）ごとの行に分ける。読めない行（"\ No newline…" など）は捨てる */
export function parsePatch(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | undefined;
  let oldNo = 0;
  let newNo = 0;
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  // 末尾の改行が作る空の行は読まない
  if (lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) {
    const header = HUNK_HEADER.exec(line);
    if (header) {
      oldNo = Number(header[1]);
      newNo = Number(header[2]);
      current = { newStart: newNo, lines: [] };
      hunks.push(current);
      continue;
    }
    if (line.startsWith("\\")) continue;
    // 先頭に @@ が無い patch でも、1 つのまとまりとして読む
    if (!current) {
      current = { lines: [] };
      hunks.push(current);
    }
    const mark = line[0];
    if (mark === "+") current.lines.push({ kind: "add", text: line.slice(1), newNo: newNo++ });
    else if (mark === "-") current.lines.push({ kind: "del", text: line.slice(1), oldNo: oldNo++ });
    else current.lines.push({ kind: "ctx", text: mark === " " ? line.slice(1) : line, oldNo: oldNo++, newNo: newNo++ });
  }
  return hunks.filter((h) => h.lines.length > 0);
}

/** 先頭から max 行までに切る（hunk をまたいで数える）。切った行数も返す */
export function foldHunks(hunks: DiffHunk[], max: number = MAX_DIFF_LINES): { hunks: DiffHunk[]; hidden: number } {
  const total = hunks.reduce((n, h) => n + h.lines.length, 0);
  if (total <= max) return { hunks, hidden: 0 };
  const out: DiffHunk[] = [];
  let left = max;
  for (const hunk of hunks) {
    if (left <= 0) break;
    out.push(hunk.lines.length <= left ? hunk : { ...hunk, lines: hunk.lines.slice(0, left) });
    left -= hunk.lines.length;
  }
  return { hunks: out, hidden: total - max };
}

/** 差分の出し方。patch が無い理由によって案内を分ける */
export type DiffView =
  | { kind: "hunks"; hunks: DiffHunk[] }
  /** 名前の変更だけ（中身は同じ） */
  | { kind: "rename-only" }
  /** 中身の変更が無い（権限・モードの変更など） */
  | { kind: "no-content-change" }
  /** GitHub が patch を省いた（変更が大きすぎる、またはバイナリ） */
  | { kind: "unavailable" };

export function diffView(file: Pick<CommitFile, "status" | "additions" | "deletions" | "patch">): DiffView {
  if (typeof file.patch === "string" && file.patch.trim() !== "") {
    const hunks = parsePatch(file.patch);
    if (hunks.length > 0) return { kind: "hunks", hunks };
  }
  // 変更行が 0 でも、追加・削除・バイナリなど patch が無い理由が分からないものは「出せない」に倒す（「変更なし」と誤って伝えない）
  if (file.additions === 0 && file.deletions === 0 && (file.status === "renamed" || file.status === "modified" || file.status === "changed")) {
    return { kind: file.status === "renamed" ? "rename-only" : "no-content-change" };
  }
  return { kind: "unavailable" };
}
