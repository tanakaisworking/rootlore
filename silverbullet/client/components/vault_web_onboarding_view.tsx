// vault-web: 初回の案内（3画面）。リポジトリをつないでいない人の最初の起動で出す。いつでも飛ばせる。
// 出し分けは vault_web_onboarding.ts。設定の「使い方を見る」からも開ける（見直し）。
// 「GitHub でつなぐ」は既存の接続ページ（ホームの「GitHubに接続」と同じ行き先）、
// 「見本を見る」は案内を閉じるだけ（つないでいない間は、同梱の見本ノートが開いている）。
// つないである人が見直したときは、3画面目に「閉じる」だけを出す（つなぐ案内は出さない）。
import { useEffect, useRef, useState } from "preact/hooks";
import type { Client } from "../client.ts";
import { t } from "../vault_web_i18n.ts";
import {
  markOnboardingDone,
  rememberConnected,
  type OnboardingSlide,
  onboardingArrival,
  onboardingOpenEvent,
  onboardingSlides,
  shouldShowOnboarding,
} from "../vault_web_onboarding.ts";
import { ConnectArt, HistoryArt, HubArt } from "./vault_web_onboarding_art.tsx";
import { openVaultWebPage } from "./vault_web_pages.ts";

const arts = { hub: HubArt, history: HistoryArt, connect: ConnectArt };

function storage(): Storage | undefined {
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
  onKeyDown?: (e: KeyboardEvent) => void;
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
    <div
      className="vw-ob"
      role="dialog"
      aria-modal="true"
      aria-labelledby="vw-ob-title"
      ref={p.dialogRef}
      onKeyDown={p.onKeyDown}
    >
      <div className="vw-ob-inner">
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
            {connected ? t("閉じる", "Close") : t("スキップ", "Skip")}
          </button>
        </div>
        <div className="vw-ob-stage" key={index}>
          <Art />
          <h2
            id="vw-ob-title"
            className="vw-ob-title"
            tabIndex={-1}
            ref={p.headingRef}
          >
            {slide.title}
          </h2>
          <p className="vw-ob-body">
            {slide.body.split("\n").map((sentence, i) => (
              <span key={sentence}>
                {i > 0 && " "}
                <span className="vw-ob-sentence">{sentence}</span>
              </span>
            ))}
          </p>
        </div>
        <div className="vw-ob-bottom">
          <ol
            className="vw-ob-dots"
            aria-label={t(
              `${index + 1} / ${slides.length}`,
              `${index + 1} of ${slides.length}`,
            )}
          >
            {slides.map((s, i) => (
              <li
                key={s.art}
                className={i === index ? "current" : ""}
                aria-current={i === index ? "step" : undefined}
              />
            ))}
          </ol>
          <div className="vw-ob-actions">
            {last && !connected && (
              <>
                <button
                  type="button"
                  className="vw-ob-primary"
                  onClick={p.onConnect}
                >
                  {t("GitHub でつなぐ", "Connect with GitHub")}
                </button>
                <button
                  type="button"
                  className="vw-ob-secondary"
                  onClick={p.onSample}
                >
                  {t("見本を見る", "See a sample")}
                </button>
              </>
            )}
            {last && connected && (
              <button
                type="button"
                className="vw-ob-primary"
                onClick={p.onSkip}
              >
                {t("閉じる", "Close")}
              </button>
            )}
            {!last && (
              <>
                {index > 0 && (
                  <button
                    type="button"
                    className="vw-ob-secondary"
                    onClick={p.onBack}
                  >
                    {t("戻る", "Back")}
                  </button>
                )}
                <button
                  type="button"
                  className="vw-ob-primary"
                  onClick={p.onNext}
                >
                  {t("次へ", "Next")}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function Onboarding({ client }: { client: Client }) {
  const connected = client.bootConfig.connected !== false;
  const [open, setOpen] = useState(() =>
    shouldShowOnboarding(client.bootConfig, storage(), onboardingArrival()),
  );
  const [index, setIndex] = useState(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const slides = onboardingSlides(t);

  // つないである人には出さない。つないだ記録を残し、あとで接続を外しても案内を出さない
  useEffect(() => {
    rememberConnected(client.bootConfig, storage());
  }, [client.bootConfig]);

  // 設定の「使い方を見る」。最初の画面から開く
  useEffect(() => {
    const show = () => {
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
    markOnboardingDone(storage());
    setOpen(false);
    then?.();
  };
  // キーボードは画面全体で受ける（案内の外をクリックしてフォーカスが外れても、Esc・←→・Tab が効く）
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return finish();
      if (e.key === "ArrowRight" && index < slides.length - 1)
        return setIndex(index + 1);
      if (e.key === "ArrowLeft" && index > 0) return setIndex(index - 1);
      if (e.key !== "Tab") return;
      // 案内の中でだけフォーカスを回す。外にあるときは、案内の中へ戻す
      const items = dialogRef.current?.querySelectorAll<HTMLElement>("button");
      if (!items?.length) return;
      const first = items[0]!;
      const end = items[items.length - 1]!;
      const active = document.activeElement;
      const inside = !!active && !!dialogRef.current?.contains(active);
      if (!inside) {
        e.preventDefault();
        (e.shiftKey ? end : first).focus();
      } else if (
        e.shiftKey &&
        (active === first || active === headingRef.current)
      ) {
        e.preventDefault();
        end.focus();
      } else if (!e.shiftKey && active === end) {
        e.preventDefault();
        first.focus();
      }
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, [open, index]);

  if (!open) return null;

  const connect = () =>
    finish(
      () =>
        void openVaultWebPage(client, "account").catch((e) =>
          client.reportError(e, "open page"),
        ),
    );

  return (
    <OnboardingPanel
      slides={slides}
      index={index}
      connected={connected}
      onSkip={() => finish()}
      onBack={() => setIndex(index - 1)}
      onNext={() => setIndex(index + 1)}
      onConnect={connect}
      onSample={() => finish()}
      headingRef={headingRef}
      dialogRef={dialogRef}
    />
  );
}
