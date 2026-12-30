// vault-web: ホーム・設定・アカウントのページの外枠。本文の代わりに出す（本文は CSS で隠す）。
// 中身の幅と余白は、ふつうのノートの本文（.cm-content の --editor-width と左右 20px）にそろえる
import type { ComponentChildren } from "preact";
import { t } from "../vault_web_i18n.ts";

/** 本文の場所に出す読み込み中の印（index.html の起動中の印と同じ見た目） */
export function LoadingMark({
  children,
  spinning = true,
  reload = false,
}: {
  children: ComponentChildren;
  spinning?: boolean;
  /** 「再読み込み」を添える */
  reload?: boolean;
}) {
  return (
    <div className="vw-boot vw-boot-inline" role="status">
      {spinning && <span className="vw-boot-spinner" aria-hidden="true" />}
      <span>{children}</span>
      {reload && (
        <button type="button" className="vw-home-connect" onClick={() => location.reload()}>
          {t("再読み込み", "Reload")}
        </button>
      )}
    </div>
  );
}

export function PageFrame({
  title,
  className,
  children,
}: {
  title: string;
  /** ページごとの見た目（.vw-home など） */
  className?: string;
  children: ComponentChildren;
}) {
  return (
    <main className="vw-page" aria-label={title}>
      <div className={className ? `vw-page-content ${className}` : "vw-page-content"}>
        <h1 className="vw-page-heading">{title}</h1>
        {children}
      </div>
    </main>
  );
}

/**
 * ノートの本文の代わりに出す、状態の案内（存在しません・同期中・読み込めませんでした・ログイン案内）の共通の見せ方。
 * 画面の中央に枠（カード）を置き、アイコン・短い見出し・説明・ボタンをまとめる。ノートのタイトル欄や本文と見分けがつくようにする。
 * 色と枠は他のページ（.vw-home-welcome）と同じ決まり（ui-surface-border-color、subtle-background-color、アクセント色）を使う
 */
export function StatusCard({
  icon,
  title,
  alert = false,
  busy = false,
  children,
}: {
  /** 見出しの上の印。飾りなので読み上げない */
  icon: ComponentChildren;
  title: string;
  /** 確かめられなかったなど、すぐ読み上げたい案内 */
  alert?: boolean;
  /** 確かめている最中 */
  busy?: boolean;
  children?: ComponentChildren;
}) {
  return (
    <main className="vw-page vw-status" aria-busy={busy || undefined}>
      <section className="vw-status-card" role={alert ? "alert" : undefined} aria-label={title}>
        <div className="vw-status-icon" aria-hidden="true">{icon}</div>
        <h1 className="vw-status-title">{title}</h1>
        {children && <div className="vw-status-body">{children}</div>}
      </section>
    </main>
  );
}
