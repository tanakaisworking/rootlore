// vault-web: 設定のページの共通部品。見出しのアイコン、選択肢、スイッチ、ボタンのアイコン付きラベル。
// 文字が読めなくても、アイコンと形で何の設定か・押せるかが分かるようにする。
import type { ComponentChildren } from "preact";
import { Check } from "preact-feather";
import { useRef } from "preact/hooks";
import { t } from "../vault_web_i18n.ts";

/** 設定の1区画。アイコン付きの見出しを出す */
export function SettingsSection({
  icon,
  title,
  className,
  busy = false,
  id,
  children,
}: {
  icon?: ComponentChildren;
  title: string;
  /** コマンドや直接のアドレスから、この欄までスクロールするための目印 */
  id?: string;
  className?: string;
  busy?: boolean;
  children: ComponentChildren;
}) {
  return (
    <section
      id={id}
      className={
        className ? `vw-dialog-section ${className}` : "vw-dialog-section"
      }
      aria-busy={busy || undefined}
    >
      <h3 className="vw-settings-title">
        {icon && (
          <span className="vw-settings-icon" aria-hidden="true">
            {icon}
          </span>
        )}
        <span>{title}</span>
      </h3>
      {children}
    </section>
  );
}

/** ボタンやラベルの中の、アイコン＋文字 */
export function IconLabel({
  icon,
  children,
}: {
  icon?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <span className="vw-icon-label">
      {icon && (
        <span className="vw-icon-label-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <span>{children}</span>
    </span>
  );
}

export type ChoiceOption<T extends string> = [
  value: T,
  label: string,
  icon?: ComponentChildren,
];

/** 横に並んだ選択肢。選んでいるものに色とチェックを付ける */
export function Choices<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled = false,
  tiles = false,
}: {
  label: string;
  options: ChoiceOption<T>[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  /** アイコンを上に置いた大きめの選択肢（テーマなど） */
  tiles?: boolean;
}) {
  return (
    <div
      className={tiles ? "vw-choices vw-choices-tiles" : "vw-choices"}
      role="radiogroup"
      aria-label={label}
    >
      {options.map(([key, text, icon]) => {
        const checked = value === key;
        return (
          <button
            type="button"
            key={key}
            role="radio"
            aria-checked={checked}
            disabled={disabled}
            onClick={() => onChange(key)}
          >
            {icon && (
              <span className="vw-choice-icon" aria-hidden="true">
                {icon}
              </span>
            )}
            <span className="vw-choice-text">{text}</span>
            {checked && (
              <span className="vw-choice-check" aria-hidden="true">
                <Check size={13} />
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** 入り切りを切り替えるスイッチ。つまみの位置と色で状態が分かる */
export function Switch({
  label,
  checked,
  onChange,
  disabled = false,
  onLabel,
  offLabel,
}: {
  /** 何のスイッチか（読み上げ用。画面には出さない） */
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  onLabel?: string;
  offLabel?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className="vw-switch"
      onClick={() => onChange(!checked)}
    >
      <span className="vw-switch-track" aria-hidden="true">
        <span className="vw-switch-thumb" />
      </span>
      <span className="vw-switch-state" aria-hidden="true">
        {checked
          ? (onLabel ?? t("オン", "On"))
          : (offLabel ?? t("オフ", "Off"))}
      </span>
    </button>
  );
}

export type TabItem<T extends string> = { id: T; label: string; icon?: ComponentChildren };

/** 矢印・Home・End で移った先のタブ。端でつながる。対象外のキーや、いまのタブが並びに無いときは undefined */
export function nextTabId<T extends string>(ids: T[], current: T, key: string): T | undefined {
  const i = ids.indexOf(current);
  if (i < 0) return undefined;
  if (key === "ArrowRight") return ids[(i + 1) % ids.length];
  if (key === "ArrowLeft") return ids[(i - 1 + ids.length) % ids.length];
  if (key === "Home") return ids[0];
  if (key === "End") return ids[ids.length - 1];
  return undefined;
}

/**
 * 画面の上に横に並ぶタブ（設定の画面）。選んだタブの中身だけを出すのは呼ぶ側（SettingsTabPanel）。
 * 左右の矢印・Home・End で移れる（移った先を選び、フォーカスも移す）。幅が足りないときは横にスクロールする
 */
export function SettingsTabs<T extends string>({
  label,
  idPrefix,
  tabs,
  value,
  onChange,
}: {
  label: string;
  idPrefix: string;
  tabs: TabItem<T>[];
  value: T;
  onChange: (tab: T) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const move = (event: KeyboardEvent) => {
    const next = nextTabId(tabs.map((tab) => tab.id), value, event.key);
    if (next === undefined) return;
    event.preventDefault();
    onChange(next);
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`#${idPrefix}-tab-${next}`)?.focus());
  };
  return (
    <div className="vw-settings-tabs" role="tablist" aria-label={label} ref={list} onKeyDown={move}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          id={`${idPrefix}-tab-${tab.id}`}
          aria-selected={tab.id === value}
          aria-controls={`${idPrefix}-panel-${tab.id}`}
          tabIndex={tab.id === value ? 0 : -1}
          className="vw-settings-tab"
          onClick={() => onChange(tab.id)}
        >
          {tab.icon && (
            <span className="vw-settings-tab-icon" aria-hidden="true">
              {tab.icon}
            </span>
          )}
          <span>{tab.label}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * タブの中身。タブの aria-controls が指す先がいつもあるよう、枠はすべてのタブぶん描く。
 * 中身は一度開いたタブだけ描き（開くまで読み込みを始めない）、開いたあとは隠すだけで残す
 * （入力途中の内容や読み込み済みの表示が、タブを行き来しても消えない）
 */
export function SettingsTabPanel({
  idPrefix,
  id,
  active,
  opened,
  children,
}: {
  idPrefix: string;
  id: string;
  active: boolean;
  /** 一度でも開いたタブか */
  opened: boolean;
  children: ComponentChildren;
}) {
  return (
    <div
      className="vw-settings-panel"
      role="tabpanel"
      id={`${idPrefix}-panel-${id}`}
      aria-labelledby={`${idPrefix}-tab-${id}`}
      hidden={!active}
    >
      {(active || opened) && children}
    </div>
  );
}
