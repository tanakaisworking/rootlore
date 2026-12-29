// vault-web: 設定のページの共通部品。見出しのアイコン、選択肢、スイッチ、ボタンのアイコン付きラベル。
// 文字が読めなくても、アイコンと形で何の設定か・押せるかが分かるようにする。
import type { ComponentChildren } from "preact";
import { Check } from "preact-feather";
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
