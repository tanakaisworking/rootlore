# Obsidian Sync から Rootlore の同期に移る

English: [migrate-from-obsidian-sync.md](migrate-from-obsidian-sync.md)

Obsidian Sync（Obsidian 公式の有料同期）で使っている保管庫（Vault）を、GitHub のリポジトリに置き、Rootlore の同期（`rootlore sync`）でパソコンのフォルダとそろえるまでの手順です。Obsidian はこれまでどおり同じフォルダを開いて使えます。

**始める前に、いちばん大事なこと:** Obsidian Sync と Rootlore の同期を同じフォルダで同時に動かさないでください。両方が同じファイルを書き換えるので、変更がぶつかって食い違いの写しが増えたり、片方の変更がもう片方に上書きされたりします。手順 4 で Obsidian Sync を切断してから始めます。

## 何が変わるか

- ノートの正本は GitHub のリポジトリになります。パソコンのフォルダで編集すると数秒後に GitHub に送られ、GitHub の変更は1分ほどでフォルダに届きます。
- 自動で動き続ける同期（常駐）は Mac と Windows で使えます。Linux では `rootlore sync run` を自分で動かし続けます。
- スマホの Obsidian アプリには同期されません（下の「スマホでは」）。
- 同期するのは、ノート（`.md`・`.base`）、`.canvas`、画像（png・jpg・gif・webp・avif・svg・bmp）と PDF です。ノートと `.canvas` は 1 MB まで、画像と PDF は 10 MB までです。音声・動画などほかの種類のファイルと、`.` で始まる隠しフォルダの中身は送らず、そのフォルダに残ります。
- `.obsidian/`（テーマ・スニペット・プラグインとその設定）は、最初は同期しません。あとでオンにできます（手順 7）。

## 1. GitHub にリポジトリを作る

GitHub で新しいリポジトリを作ります。

- **非公開（Private）をおすすめします。** ノートは公開リポジトリでは誰でも読めます。また、公開リポジトリでは `.obsidian/` の同期をオンにできません（プラグインの設定に API キーなどが入っていることがあるため）。
- **「Add a README file」にチェックを入れて作ってください。** コミットが1つもない空のリポジトリでは同期を始められません（「GitHub のリポジトリが空です」と出ます）。作ったあとで気づいたら、GitHub の画面でファイルを1つ作れば始められます。

## 2. Rootlore をインストールしてログインする

Mac または Windows のアプリを [最新のリリース](https://github.com/tanakaisworking/rootlore/releases/latest) から入れます。同期はアプリに入っている `rootlore` コマンドが行います。

同期のログインは、ブラウザで GitHub にログインし、手順 1 のリポジトリを選ぶ流れです（Rootlore の GitHub App をそのリポジトリに入れます）。アプリの「設定 → Obsidian と同期」で手順 5 の「比べる」を押したときにログインが要れば「ログイン」のボタンが出ます。ターミナルなら `rootlore login` です。

## 3. 同期するフォルダを決める

今の Obsidian の保管庫のフォルダをそのまま選べます。中身は消えません。手元だけにあるノートは GitHub に送られます。

- iCloud Drive・Dropbox・Google Drive・OneDrive などのクラウドの同期フォルダは選べません（二重の同期で食い違いや消失が起きるため）。保管庫がそこにあるときは、Obsidian を閉じてから保管庫のフォルダをクラウドの外（たとえば `~/Vaults/`）に移し、Obsidian の「フォルダを保管庫として開く」で開き直してください。
- 同期フォルダは、1台のパソコンで1つです。

## 4. Obsidian Sync を切断する

同期を始める前に、Obsidian Sync を止めます。

1. Obsidian Sync の同期が終わっていることを確かめます（ほかの端末の変更がこのパソコンに届いている状態にする）。
2. Obsidian の **設定 → Sync** で、リモート保管庫（Remote vault）の **Disconnect** を押します。
3. ほかのパソコンやスマホでも、同じ保管庫の Obsidian Sync を切断します。切断しないままの端末で編集すると、その変更は Obsidian Sync の中にだけ残り、GitHub には届きません。

## 5. 始める前に比べる（何も変えない）

**アプリ:** 「設定 → Obsidian と同期」で、手順 3 のフォルダを「選ぶ…」で選び、「比べる」を押します。

**ターミナル:**

```sh
rootlore sync init ~/Vaults/MyVault --dry-run
```

どちらも、フォルダと GitHub を比べて4つに分けた件数を見せるだけで、ファイルを送ったり書き換えたりはしません。

| 区分 | 始めると |
| --- | --- |
| 一致 | そのまま |
| 手元のみ | GitHub に送る |
| GitHub のみ | フォルダに取り込む |
| 食い違い | GitHub の版にそろえ、手元の版は同じ場所の `.conflicted-日時` の写しに残す |

GitHub のリポジトリが新しければ、ほとんどが「手元のみ」になり、README などが「GitHub のみ」になります。「食い違い」が思ったより多いときは、選んだリポジトリやフォルダが合っているかを確かめてください。

## 6. 同期を始める

**アプリ:** 「Obsidian Sync をオフにする」のチェック（「オフにした（または使っていない）」）を入れると「同期を始める」を押せます。ノートを取り込み、ログインしたら自動で同期が動くように登録します。アプリを閉じても同期は続きます。

**ターミナル:**

```sh
rootlore sync init ~/Vaults/MyVault   # 手順 5 と同じ比較を出してから、そろえる
rootlore sync install                 # 常駐を今すぐ動かし、ログインのたびに自動で動かす
```

常駐の置き場所とログ:

- macOS: ログイン項目（`~/Library/LaunchAgents/app.rootlore.sync.plist`）。ログは `~/Library/Logs/Rootlore/sync.log`。
- Windows: `HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run` の `app.rootlore.sync`。管理者の権限は要りません。ログは `%LOCALAPPDATA%\jp.hibachi.rootlore\logs\sync.log`。

ログには件数と出来事の種類だけが残り、ファイル名やノートの本文は残りません。

## 7. あとからできること

- **`.obsidian/` の設定も同期する:** アプリの「.obsidian/ の設定も同期」をオン、またはターミナルで `rootlore sync config --obsidian on`。テーマ・スニペット・プラグインとその設定をそろえます。ワークスペースの配置（`workspace*.json`）は同期しません。公開リポジトリではオンにできません。
- **様子を見る:** アプリの「Obsidian と同期」、またはターミナルで `rootlore sync status`。

## 食い違いが出たとき

同じノートがフォルダと GitHub の両方で変わると、ノートは GitHub の版になり、隣に `ノート名.conflicted-20261212-153000.md` のような写しができます。写しには、手元の版と GitHub の版が印（`<<<<<<<`・`=======`・`>>>>>>>`）で区切られて両方入っています。画像や PDF は両方の版をそのまま残します。

1. 写しを読み、残したい内容に元のノートを直します（アプリの「競合」の一覧から、ノートと写しを Obsidian で開けます）。
2. 写しを消します。

次の同期で、直したノートが送られ、写しは GitHub からも消えます。食い違いが残っているあいだは、アプリと `rootlore sync status` に一覧が出ます（Mac と Windows の通知にも出ます）。

一度に多くのファイルが消えたとき（20 件を超える、など）は、間違いを防ぐために削除を送らずに止めます。消してよければ `rootlore sync confirm-deletes`、戻すなら `rootlore sync restore` です。

## 止め方

- **一時停止:** アプリの「一時停止」、または `rootlore sync pause`（再開は `rootlore sync resume`）。
- **やめる:** アプリの「バックグラウンド同期を止める」、または `rootlore sync uninstall`。常駐を止め、ログインしても動かなくなります。フォルダのノートと GitHub のノートはどちらもそのまま残ります。

## Obsidian Sync に戻すとき

1. 上の「やめる」で Rootlore の同期を止めます。
2. フォルダに `.conflicted-` の写しが残っていれば、先に片付けます（残すと Obsidian Sync がそのまま送ります）。
3. Obsidian の **設定 → Sync** で、リモート保管庫にもう一度つなぎます。

GitHub のリポジトリはそのまま残るので、あとで Rootlore の同期をまた始めることもできます。

## スマホでは

スマホの Obsidian アプリのフォルダは Rootlore の同期の対象ではありません。Obsidian Sync を切断したあとは、スマホの保管庫は更新されず、そこでの編集もどこにも届きません。

スマホからノートを使うときは、次の2つがあります。

- **Web 版:** ブラウザで [rootlore.app/v](https://rootlore.app/v/) を開き、GitHub でログインします。GitHub の同じリポジトリを直接読み書きします（ベータ。スマホでの読みやすさは改善中です）。
- **AI アプリから（リモート MCP）:** リモート MCP に対応した AI アプリ（Claude、ChatGPT など）に `https://rootlore.app/mcp` を追加すると、その AI アプリがノートを検索し、読み、要約を書き戻せます。削除と名前の変更はできません。追加のしかたはアプリによって違います（README の「Use with AI apps (MCP)」）。
