// vault-web: ホームの画面。「AI の今」を見る場所で、上から最近の更新（タイムライン）、知識マップ。
// 草のグラフ・成長の記録・書き手の内訳は「統計」タブ（vault_web_stats_view.tsx）。
// 中身は vault_web_home.ts が GitHub から取って homeState に残す。知識マップは vault_web_knowledge_map_view.tsx。
// 設定のページと同じく、本文の代わりに出す（vault_web_dialogs.tsx の VaultWebPageView から）。
import { useState } from "preact/hooks";
import type { Client } from "../client.ts";
import { t } from "../vault_web_i18n.ts";
import { PageFrame } from "./vault_web_page_frame.tsx";
import { ConnectButton } from "./vault_web_connect_card.tsx";
import { RecentUpdates } from "./vault_web_home_timeline.tsx";
import { useHomeState } from "../vault_web_home_state_hook.ts";
import { Section } from "./vault_web_home_parts.tsx";
import { openVaultWebPage } from "./vault_web_pages.ts";
import { KnowledgeMap } from "./vault_web_knowledge_map_view.tsx";

export function HomeView({ client }: { client: Client }) {
  const state = useHomeState();
  const [mapFull, setMapFull] = useState(false);
  // まだ GitHub に繋いでいないときは、3つの欄が何を出す場所かを、見本つきで見せる。
  // 繋ぐ前に「ここに何が出るのか」が分かるようにするため（操作の行き止まりにしない）
  if (client.bootConfig.connected === false) return <DisconnectedHome client={client} />;
  return (
    <PageFrame title={t("ホーム", "Home")} className="vw-home">
        <Section
          title={t("最近の更新", "Recent updates")}
          action={
            // タイムラインを押し下げないよう、見出しの右に小さく置く
            <button
              type="button"
              className="vw-home-link-button"
              onClick={() => void openVaultWebPage(client, "stats").catch((e) => client.reportError(e, "open page"))}
            >
              {t("統計を見る", "View stats")}
            </button>
          }
        >
          <RecentUpdates client={client} state={state} />
        </Section>
        <Section
          title={t("知識マップ", "Knowledge map")}
          action={
            // 元のコマンド（Graph: Global Page Map）は iframe の中で eval して描くが、
            // CSP（scripts/build.mjs）で止まり、枠だけになる。ホームのマップをそのまま広げる
            <button type="button" className="vw-home-link-button" onClick={() => setMapFull(true)}>
              {t("全画面で開く", "Open full screen")}
            </button>
          }
        >
          <KnowledgeMap
            client={client}
            version={state.version}
            growth={state.growth}
            full={mapFull}
            onClose={() => setMapFull(false)}
          />
        </Section>
    </PageFrame>
  );
}


/**
 * まだ GitHub に繋いでいないときのホーム。
 * 3つの欄（最近の更新・統計・知識マップ）が、それぞれ何を出す場所かを、
 * 見本と一緒に見せる。上に接続の案内を置く
 */
function DisconnectedHome({ client }: { client: Client }) {
  return (
    <PageFrame title={t("ホーム", "Home")} className="vw-home">
      <section className="vw-home-welcome">
        <h2>{t("ノートを読み込みますか", "Load your notes?")}</h2>
        <p>
          {t(
            "GitHubのリポジトリにつなぐと、ノートが読めるようになります。",
            "Connect a GitHub repository to read your notes.",
          )}
        </p>
        <ConnectButton client={client} className="vw-home-connect" />
      </section>

      <Section title={t("最近の更新", "Recent updates")}>
        <ol className="vw-home-commits vw-home-preview-list" aria-hidden="true">
          <li className="vw-home-commit">
            <div className="vw-home-commit-line">
              <span className="vw-home-commit-date">11/07</span>
              <span className="vw-home-commit-title">
                {t("料金方針を更新。新しいプラン案を追記", "Update pricing policy and add a draft plan")}
              </span>
            </div>
            <div className="vw-home-files">
              <span>{t("料金方針", "Pricing policy")}</span>
              <span>{t("プラン案", "Draft plan")}</span>
            </div>
          </li>
          <li className="vw-home-commit">
            <div className="vw-home-commit-line">
              <span className="vw-home-commit-date">11/06</span>
              <span className="vw-home-commit-title">{t("議事録を3件追加", "Add 3 meeting notes")}</span>
            </div>
            <div className="vw-home-files">
              <span>{t("議事録", "Meeting notes")}</span>
              <span className="vw-home-file-more">{t("ほか2件", "+2 more")}</span>
            </div>
          </li>
        </ol>
      </Section>

      <Section title={t("統計", "Stats")}>
        <div className="vw-home-preview" aria-hidden="true">
          {Array.from({ length: 7 * 16 }, (_, i) => (
            <i key={i} data-level={[0, 0, 1, 0, 2, 0, 0, 3, 0, 1, 0, 0, 2, 0, 0, 1][i % 16]} />
          ))}
        </div>
      
        <div className="vw-home-preview vw-home-preview-growth" aria-hidden="true">
          <span style={{ height: "38%" }} />
          <span style={{ height: "52%" }} />
          <span style={{ height: "64%" }} />
          <span style={{ height: "79%" }} />
          <span style={{ height: "88%" }} />
        </div>
      </Section>

      <Section title={t("知識マップ", "Knowledge map")}>
        <div className="vw-home-preview vw-home-preview-map" aria-hidden="true">
          <svg viewBox="0 0 320 120" role="presentation">
            <line x1="60" y1="40" x2="150" y2="70" />
            <line x1="150" y1="70" x2="250" y2="35" />
            <line x1="150" y1="70" x2="210" y2="100" />
            <line x1="60" y1="40" x2="90" y2="95" />
            <circle cx="60" cy="40" r="7" />
            <circle cx="150" cy="70" r="9" />
            <circle cx="250" cy="35" r="6" />
            <circle cx="210" cy="100" r="6" />
            <circle cx="90" cy="95" r="5" />
          </svg>
        </div>
      </Section>
    </PageFrame>
  );
}
