// vault-web: コミットの差分をコンパクトに出す部品。ノートの「編集履歴」パネルとホームのタイムラインで共有する。
// 読み方・畳み方は vault_web_diff.ts。変更した所（hunk）と前後の数行だけを、追加は緑・削除は赤の背景で出す（明暗どちらのテーマでも読める色。スタイルは vault_web_theme.scss の .vw-diff）。
import { useMemo, useState } from "preact/hooks";
import { type CommitFile, diffView, foldHunks, MAX_DIFF_LINES } from "../vault_web_diff.ts";
import { t } from "../vault_web_i18n.ts";

export function CommitDiff({ file }: { file: Pick<CommitFile, "status" | "additions" | "deletions" | "patch"> }) {
  const view = useMemo(() => diffView(file), [file.status, file.additions, file.deletions, file.patch]);
  const [showAll, setShowAll] = useState(false);
  if (view.kind === "rename-only") {
    return <p className="vw-diff-note">{t("名前の変更のみで、内容は変わっていません。", "Renamed only. The content didn't change.")}</p>;
  }
  if (view.kind === "no-content-change") {
    return <p className="vw-diff-note">{t("内容の変更はありません。", "No changes to the content.")}</p>;
  }
  if (view.kind === "unavailable") {
    return (
      <p className="vw-diff-note" role="status">
        {t(
          "差分が大きすぎる、またはテキストではないため表示できません。",
          "The diff is too large or isn't text, so it can't be shown.",
        )}
      </p>
    );
  }
  const { hunks, hidden } = showAll ? { hunks: view.hunks, hidden: 0 } : foldHunks(view.hunks, MAX_DIFF_LINES);
  const total = hunks.reduce((n, h) => n + h.lines.length, 0) + hidden;
  return (
    <div className="vw-diff" role="group" aria-label={t("変更内容", "Changes")} tabIndex={0}>
      {hunks.map((hunk, h) => (
        <div className="vw-diff-hunk" key={h}>
          {hunk.newStart !== undefined && (
            <div className="vw-diff-hunk-head">{t(hunk.newStart + " 行目付近", "Around line " + hunk.newStart)}</div>
          )}
          {hunk.lines.map((line, i) => (
            <div className="vw-diff-line" data-kind={line.kind} key={i}>
              {line.kind === "ctx"
                ? <span className="vw-diff-mark" aria-hidden="true">{" "}</span>
                : (
                  <span
                    className="vw-diff-mark"
                    role="img"
                    aria-label={line.kind === "add" ? t("追加", "Added") : t("削除", "Removed")}
                  >
                    {line.kind === "add" ? "+" : "−"}
                  </span>
                )}
              <span className="vw-diff-text">{line.text === "" ? " " : line.text}</span>
            </div>
          ))}
        </div>
      ))}
      {hidden > 0 && (
        <button type="button" className="vw-home-link-button vw-diff-more" onClick={() => setShowAll(true)}>
          {t("すべて表示（残り " + hidden + " 行）", "Show all (" + hidden + " more lines of " + total + ")")}
        </button>
      )}
    </div>
  );
}
