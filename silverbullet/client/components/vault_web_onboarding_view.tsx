// vault-web: 初回の案内（3画面）。リポジトリをつないでいない人の最初の起動で出す。いつでも飛ばせる。
// 出し分けは vault_web_onboarding.ts。設定の「使い方を見る」からも開ける（見直し）。
// 「GitHub でつなぐ」は既存の接続ページ（ホームの「GitHubに接続」と同じ行き先）、
// 「見本を見る」は案内を閉じるだけ（つないでいない間は、同梱の見本ノートが開いている）。
// つないである人が見直したときは、3画面目に「閉じる」だけを出す（つなぐ案内は出さない）。
import { Button } from "@silverbulletmd/silverbullet/ui";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { Client } from "../client.ts";
import { t } from "../vault_web_i18n.ts";
import {
  markOnboardingDone,
  rememberConnected,
  type OnboardingSlide,
  onboardingArrival,
  onboardingKeyAction,
  onboardingOpenEvent,
  onboardingSlides,
  shouldShowOnboarding,
} from "../vault_web_onboarding.ts";
import { openObsidianSetup, planObsidianSetup } from "../vault_web_obsidian_setup.ts";
import { ConnectArt, HistoryArt, HubArt } from "./vault_web_onboarding_art.tsx";
import { openVaultWebPage } from "./vault_web_pages.ts";

const arts = { hub: HubArt, history: HistoryArt, connect: ConnectArt };

export function browserStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export type PanelProps = {
  slides: OnboardingSlide[];
  index: number;
  /** つないであるか（見直しのとき、最後の画面でつなぐ案内を出すかを決める） */
  connected: boolean;
  onSkip: () => void;
  onBack: () => void;
  onNext: () => void;
  onConnect: () => void;
  onSample: () => void;
  /** つないである人の見直しで、最後の画面から「Obsidian のセットアップ」へ進む */
  onObsidian?: () => void;
  headingRef?: { current: HTMLHeadingElement | null };
  dialogRef?: { current: HTMLDivElement | null };
};

/** 案内の見た目と文言。状態を持たない（テストしやすいよう、動きを持つ部品から分けた） */
export function OnboardingPanel(p: PanelProps) {
  const { slides, index, connected } = p;
  const last = index === slides.length - 1;
  const slide = slides[index]!;
  const Art = arts[slide.art];
  return (
    <OnboardingShell
      dialogRef={p.dialogRef}
      stageKey={index}
      skipLabel={connected ? t("閉じる", "Close") : t("スキップ", "Skip")}
      onSkip={p.onSkip}
      dots={{ index, count: slides.length }}
      actions={
        <>
          {last && !connected && (
            <>
              <Button
                variant="primary"
                class="vw-ob-action"
                onClick={p.onConnect}
              >
                {t("GitHub でつなぐ", "Connect with GitHub")}
              </Button>
              <Button class="vw-ob-action" onClick={p.onSample}>
                {t("見本を見る", "See a sample")}
              </Button>
            </>
          )}
          {last && connected && (
            <>
              {p.onObsidian && (
                <Button class="vw-ob-action" onClick={p.onObsidian}>
                  {t("Obsidian のセットアップ", "Set up Obsidian")}
                </Button>
              )}
              <Button variant="primary" class="vw-ob-action" onClick={p.onSkip}>
                {t("閉じる", "Close")}
              </Button>
            </>
          )}
          {!last && (
            <>
              {index > 0 && (
                <Button class="vw-ob-action" onClick={p.onBack}>
                  {t("戻る", "Back")}
                </Button>
              )}
              <Button
                variant="primary"
                class="vw-ob-action"
                onClick={p.onNext}
              >
                {t("次へ", "Next")}
              </Button>
            </>
          )}
        </>
      }
    >
      <Art />
      <SlideText title={slide.title} body={slide.body} headingRef={p.headingRef} />
    </OnboardingShell>
  );
}

/** 案内の枠（ロゴ、飛ばす、中身、進み具合の点、ボタン）。初回の案内と「Obsidian のセットアップ」が使う */
export function OnboardingShell(p: {
  dialogRef?: { current: HTMLDivElement | null };
  /** 変わると、中身を入れ替えて最初から見せる */
  stageKey: string | number;
  skipLabel: string;
  /** 中身の高さが画面ごとに違っても、ロゴとボタンの位置を動かさない */
  steady?: boolean;
  onSkip: () => void;
  dots?: { index: number; count: number };
  actions: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <div
      className="vw-ob"
      role="dialog"
      aria-modal="true"
      aria-labelledby="vw-ob-title"
      ref={p.dialogRef}
    >
      <div className="vw-ob-inner" data-steady={p.steady ? "" : undefined}>
        <div className="vw-ob-top">
          <span className="vw-ob-brand">
            <img
              className="vw-ob-logo vw-ob-logo-light"
              src="/v/.client/rootlore-logo-horizontal.png"
              alt="Rootlore"
            />
            <img
              className="vw-ob-logo vw-ob-logo-dark"
              src="/v/.client/rootlore-logo-horizontal-dark.png"
              alt=""
            />
          </span>
          <button type="button" className="vw-ob-skip" onClick={p.onSkip}>
            {p.skipLabel}
          </button>
        </div>
        <div className="vw-ob-stage" key={p.stageKey}>
          {p.children}
        </div>
        <div className="vw-ob-bottom">
          {p.dots && (
            <ol
              className="vw-ob-dots"
              aria-label={t(
                `${p.dots.index + 1} / ${p.dots.count}`,
                `${p.dots.index + 1} of ${p.dots.count}`,
              )}
            >
              {Array.from({ length: p.dots.count }, (_, i) => (
                <li
                  key={i}
                  className={i === p.dots!.index ? "current" : ""}
                  aria-current={i === p.dots!.index ? "step" : undefined}
                />
              ))}
            </ol>
          )}
          <div className="vw-ob-actions">{p.actions}</div>
        </div>
      </div>
    </div>
  );
}

/** 見出しと本文。本文は文ごとに折り返す。compact は、下に操作が続く画面用（行数をそろえる余白を取らない） */
export function SlideText({ eyebrow, title, body, headingRef, compact }: {
  /** 見出しの上に小さく添える、案内の名前 */
  eyebrow?: string;
  title: string;
  body: string;
  headingRef?: { current: HTMLHeadingElement | null };
  compact?: boolean;
}) {
  return (
    <>
      {eyebrow && <p className="vw-ob-eyebrow">{eyebrow}</p>}
      <h2 id="vw-ob-title" className="vw-ob-title" data-compact={compact ? "" : undefined} tabIndex={-1} ref={headingRef}>
        {title}
      </h2>
      {body && (
        <p className="vw-ob-body" data-compact={compact ? "" : undefined}>
          {body.split("\n").map((sentence, i) => (
            <span key={sentence}>
              {i > 0 && t("", " ")}
              <span className="vw-ob-sentence">{sentence}</span>
            </span>
          ))}
        </p>
      )}
    </>
  );
}

/** 案内が開いている間のキーボード操作。画面全体で受ける（案内の外をクリックしてフォーカスが外れても、Esc・←→・Tab が効く） */
export function useOnboardingKeys({ open, dialogRef, headingRef, index, count, onClose, onMove }: {
  open: boolean;
  dialogRef: { current: HTMLDivElement | null };
  headingRef: { current: HTMLHeadingElement | null };
  index: number;
  count: number;
  onClose: () => void;
  onMove: (index: number) => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const items = dialogRef.current?.querySelectorAll<HTMLElement>(
        "button:not(:disabled), a[href], input, summary",
      );
      if (!items?.length) return;
      const active = document.activeElement;
      const action = onboardingKeyAction({
        key: e.key,
        shiftKey: e.shiftKey,
        index,
        count,
        inside: !!active && !!dialogRef.current?.contains(active),
        atFirst: active === items[0] || active === headingRef.current,
        atLast: active === items[items.length - 1],
        otherModalOpen: !!document.querySelector(
          ".sb-modal-backdrop, dialog[open]",
        ),
      });
      if (!action) return;
      if (action === "close") return onClose();
      if (action === "next") return onMove(index + 1);
      if (action === "back") return onMove(index - 1);
      e.preventDefault();
      (action === "focus-first" ? items[0]! : items[items.length - 1]!).focus();
    };
    // 手前（capture）で受ける。ほかのモーダルが先にキーを受けて閉じてしまう前に、開いているかを見るため
    globalThis.addEventListener("keydown", onKey, true);
    return () => globalThis.removeEventListener("keydown", onKey, true);
  });
}

export function Onboarding({ client }: { client: Client }) {
  const connected = client.bootConfig.connected !== false;
  const [open, setOpen] = useState(() =>
    shouldShowOnboarding(client.bootConfig, browserStorage(), onboardingArrival()),
  );
  const [index, setIndex] = useState(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  /** 設定の「使い方を見る」から開いたときの、押したボタン。閉じたらフォーカスを返す */
  const opener = useRef<HTMLElement | null>(null);
  const slides = onboardingSlides(t);

  // つないである人には出さない。つないだ記録を残し、あとで接続を外しても案内を出さない
  useEffect(() => {
    rememberConnected(client.bootConfig, browserStorage());
  }, [client.bootConfig]);

  // 設定の「使い方を見る」。最初の画面から開く
  useEffect(() => {
    const show = () => {
      opener.current = document.activeElement as HTMLElement | null;
      setIndex(0);
      setOpen(true);
    };
    globalThis.addEventListener(onboardingOpenEvent, show);
    return () => globalThis.removeEventListener(onboardingOpenEvent, show);
  }, []);

  // 画面が変わったら見出しに移して、読み上げに新しい画面を伝える
  useEffect(() => {
    if (open) headingRef.current?.focus();
  }, [open, index]);

  const finish = (then?: () => void) => {
    markOnboardingDone(browserStorage());
    setOpen(false);
    if (opener.current?.isConnected) opener.current.focus();
    opener.current = null;
    then?.();
  };
  useOnboardingKeys({
    open,
    dialogRef,
    headingRef,
    index,
    count: slides.length,
    onClose: () => finish(),
    onMove: setIndex,
  });

  if (!open) return null;

  // つなぐほうへ進んだ人には、つないで戻ってきた起動で、続きの「Obsidian のセットアップ」を出す
  const connect = () => {
    planObsidianSetup(browserStorage());
    finish(
      () =>
        void openVaultWebPage(client, "account").catch((e) =>
          client.reportError(e, "open page"),
        ),
    );
  };

  return (
    <OnboardingPanel
      slides={slides}
      index={index}
      connected={connected}
      onSkip={() => finish()}
      onBack={() => setIndex(index - 1)}
      onNext={() => setIndex(index + 1)}
      onConnect={connect}
      onSample={() => {
        planObsidianSetup(browserStorage());
        finish();
      }}
      onObsidian={() => finish(openObsidianSetup)}
      headingRef={headingRef}
      dialogRef={dialogRef}
    />
  );
}
