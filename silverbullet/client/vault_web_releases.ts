// vault-web: アプリの変更点（アップデート履歴）。画面に出す文はここに1つだけ持つ（日本語と英語の組）。
// 新しい版を出すときは、先頭に1件足す（desktop/README.md の手順）。デスクトップ版は、ここの先頭の版を
// 初めて開いたときに「アップデート履歴」を自動で開く（vault_web_desktop_menu.ts）。

export type Release = { version: string; date: string; ja: string[]; en: string[] };

export const releases: Release[] = [
  {
    version: "0.0.36",
    date: "2027-01-02",
    ja: [
      "サイドバーの最終更新の表記を、「5m」「3h」「1d」のような英字の略にしました。設定の「表示」タブで、日本語の表記や標準の表記に切り替えられます。",
      "「統計」ボタンを、左サイドバー下部の「設定」ボタンの隣に移しました。知識マップはホームから「統計」タブの先頭へ移し、ホームはタイムラインだけになりました。",
      "スマホの幅など、サイドバーがメインエリアに重なるときは、ページを移るとサイドバーが自動で閉じます。",
    ],
    en: [
      "The sidebar now shows the last update time in short Latin form, such as 5m, 3h and 1d. In Settings, Display, you can switch to Japanese or standard wording.",
      "The Stats button moved next to the Settings button at the bottom of the left sidebar. The knowledge map moved from Home to the top of the Stats tab, so Home is now just the timeline.",
      "When the sidebar covers the main area, as on a phone-width screen, it now closes by itself when you go to another page.",
    ],
  },
  {
    version: "0.0.35",
    date: "2026-12-31",
    ja: [
      "ノートの「編集履歴」で、各版の差分を見られるようになりました。古い版へ・新しい版へとめくれ、「この版に戻す」（確認あり）で、履歴を消さずに追記のコミットとして戻せます。ホームのタイムラインでも、展開したファイルの差分を追加の通信なしで表示します。",
      "ホームをタイムラインと知識マップに整理し、左サイドバーに「統計」タブを加えました。人とAIの比率、モデルや経路の内訳、tmp/ などを除いた成長の記録、草ヒートマップ（日をクリックするとその日のタイムラインへ）、よく更新されるノート Top 10、Vault の構成を見られます。",
      "サイドバーのファイル名の横に、最終変更の相対時刻を表示します。設定の「表示」でオン・オフできます。",
    ],
    en: [
      "Note history now shows a diff for each version. Step to older or newer versions, and use “Restore this version” (with a confirmation) to bring it back as a new commit without erasing history. The Home timeline also shows diffs for expanded files without extra requests.",
      "Home is now the timeline and the knowledge map, and the left sidebar has a new Stats tab: the human vs AI ratio, breakdowns by model and route, a growth record that can leave out folders such as tmp/, a contribution heatmap (click a day to open that day's timeline), the 10 most-updated notes, and a summary of the Vault's structure.",
      "The sidebar shows how long ago each file was last changed, next to its name. Turn it on or off in Settings, Display.",
    ],
  },
  {
    version: "0.0.34",
    date: "2026-12-31",
    ja: [
      "アプリが起動している間、約1時間ごとに新しい版を確かめ、出ていれば「最新版がリリースされています」と知らせるようにしました。「更新する」で入れ替えて開き直し、「あとで」を押すと次の起動まで出しません。",
    ],
    en: [
      "While the app is running, it now checks for a new version about every hour and shows \"A new version has been released\" when one is out. Choose Update to install and reopen, or Later to hide it until the next launch.",
    ],
  },
  {
    version: "0.0.33",
    date: "2026-12-30",
    ja: [
      "アプリで、設定の「接続中のリポジトリ」のカードなどの外部リンクを押すと、「Error: undefined」と出て開けなかったのを直しました。いつものブラウザで開きます。",
      "GitHubで履歴を見る・GitHubで編集を押したときに、実際には開いているのに「開けませんでした」と出ていたのを直しました。",
    ],
    en: [
      "Fixed external links in the app, such as the connected repository card in Settings, which showed \"Error: undefined\" and did not open. They now open in your default browser.",
      "Fixed a false \"couldn't open\" message after choosing View history on GitHub or Edit on GitHub, when the page had opened.",
    ],
  },
  {
    version: "0.0.32",
    date: "2026-12-30",
    ja: [
      "「このノートは存在しません」の画面に「再読み込み」ボタンを置きました。開いたままでも、ノートが GitHub にできたら自動で開きます。",
      "「同期しています」「読み込めませんでした」「ログインが必要です」などの案内を、画面中央の枠にまとめて、ノート本文と見分けやすくしました。",
      "左のサイドバーの「ファイル一覧」の表示切り替え（すべて・ノート・ファイル）をなくし、見出しの行全体を押して開閉できるようにしました。「最新」は「タイムライン」に名前を変えました。",
      "設定の表示タブにあった「この端末にのみ保存されます」の一文を消しました。",
    ],
    en: [
      "The \"This note doesn't exist\" screen now has a Reload button, and opens the note automatically once it appears on GitHub, even if you leave the screen open.",
      "Status messages such as \"Syncing\", \"Couldn't load the note\" and \"Sign-in required\" now sit in a card in the middle of the screen, so they are easy to tell apart from note text.",
      "Removed the view switch (All, Notes, Files) from the sidebar file list, and the whole heading row now opens and closes it. \"Recent\" is renamed \"Timeline\".",
      "Removed the \"saved on this device only\" line from the Display tab in Settings.",
    ],
  },
  {
    version: "0.0.31",
    date: "2026-12-30",
    ja: [
      "設定画面の上に、アカウント・表示・連携・スキル・要望・ヘルプ・データのタブが並ぶようになりました。見たい項目のタブを選ぶと、その欄だけが表示されます。",
      "左のサイドバーでフォルダを開閉すると、高さがなめらかに動き、矢印も回転するようになりました。OS の「視差効果を減らす」を選んでいるときは動きません。",
    ],
    en: [
      "Settings now has tabs across the top: Account, Display, Integrations, Skills, Feedback, and Help and data. Pick a tab to see only its section.",
      "Opening and closing a folder in the left sidebar now animates its height and turns its arrow. The motion is off when your system is set to reduce motion.",
    ],
  },
  {
    version: "0.0.30",
    date: "2026-12-30",
    ja: [
      "AI やコマンドで作ったばかりのノートを開いたとき、「ページが見つかりません」が先に出てから本文に切り替わっていたのを直しました。同期が終わるまで「GitHubと同期しています…」を出し、同期のあとも無いときだけ「このノートは存在しません」と表示します。",
    ],
    en: [
      "Fixed a note that was just created by an AI or a command first showing \"Page not found\" before switching to its text. Rootlore now shows \"Syncing with GitHub…\" until syncing finishes, and says \"This note doesn't exist\" only if it is still missing afterward.",
    ],
  },
  {
    version: "0.0.29",
    date: "2026-12-30",
    ja: [
      "ノートを開くと、鉛筆ボタンを押さなくてもそのまま文字を打てるようになりました。保存を押すまで GitHub には確定されません。変更があるときだけ右上に「キャンセル」と「保存」が出ます。キャンセルは最後に保存した内容に戻します。",
      "保存しないままほかのページへ移ろうとしたり、ウインドウを閉じたり、アプリを終了しようとすると、「変更が失われます」の確認が出て、保存するか編集に戻るかを選べます。",
      "ホームが、ノートの書き手や経路がわかるタイムラインになり、草の日付を押して絞り込めるようになりました。",
    ],
    en: [
      "Open a note and start typing right away, without pressing the pencil button. Nothing is committed to GitHub until you press Save. Cancel and Save appear at the top right only when there are changes, and Cancel returns to the last saved text.",
      "If you try to leave for another page, close the window or quit the app with unsaved changes, a confirmation asks whether to save or go back to editing.",
      "Home is now a timeline showing who or what wrote each change and how, and you can filter it by clicking a day in the activity grid.",
    ],
  },
  {
    version: "0.0.28",
    date: "2026-12-30",
    ja: [
      "ノートを開いて「編集履歴」を押すと、そのノートを最後に編集した人と経路、直近の編集の一覧を見られるようになりました。書き手やモデルは書き込んだ側の自己申告です。",
      "日本語の太字が潰れて読みにくかったので、太さを標準の太字にしました。",
      "左のサイドバー上部のアイコン行の下にあった区切り線を消しました。",
    ],
    en: [
      "Open a note and press Edit history to see who last edited it, how, and a list of recent edits. The writer and model are reported by whoever wrote the change.",
      "Bold Japanese text was too heavy to read, so it now uses the regular bold weight.",
      "Removed the divider line below the icon row at the top of the left sidebar.",
    ],
  },
  {
    version: "0.0.27",
    date: "2026-12-30",
    ja: [
      "ホームを開くと、前回の結果がすぐに出るようになりました。新しい変更があるときだけ、裏で計算し直します。",
      "アカウント・スキル・要望を、別のページではなく設定画面の中の項目として並べました。設定を開いて下にスクロールすると、言語やテーマと同じ画面で使えます。",
    ],
    en: [
      "Home now shows the previous result right away and recalculates in the background only when there are new changes.",
      "Account, Skills and Feedback are now sections of the Settings screen instead of separate pages. Open Settings and scroll down to use them next to Language and Theme.",
    ],
  },
  {
    version: "0.0.26",
    date: "2026-12-30",
    ja: [
      "左下に並んでいた「スキル」「アカウント」「要望」のボタンを、設定ページの「アカウントとサポート」にまとめました。左下は設定と紹介の2つだけになり、3つのページは設定から今までどおり開けます。",
    ],
    en: [
      "Moved the Skills, Account and Feedback buttons from the bottom left into Settings, under Account and support. The bottom left now has only Settings and Share, and the three pages open from Settings as before.",
    ],
  },
  {
    version: "0.0.25",
    date: "2026-12-30",
    ja: [
      "GitHub につないだあとのファイル一覧・検索・最近の更新・知識マップに、同梱の見本ノート（Library > Std > Rootlore > Demo）が混ざって出る問題を修正しました。あなたのノートは変更していません。",
    ],
    en: [
      "Fixed the bundled sample notes (Library > Std > Rootlore > Demo) showing up in the file list, search, recent changes and knowledge map after you connect to GitHub. Your own notes were not changed.",
    ],
  },
  {
    version: "0.0.24",
    date: "2026-12-27",
    ja: [
      "ホームの知識マップを、「両方」「フォルダ」「リンク」の3つの表示で切り替えられるようになりました。フォルダごとに色が付き、最後に選んだ表示を覚えます。",
      "ノートの URL を開いたとき、GitHub で確かめるまで「ページが見つかりません」を出さなくなりました。確かめている間は「GitHubと同期しています…」と出ます。",
      "rootlore.app を開いた直後の数秒間、「読み込めませんでした」が誤って出る問題を修正しました。",
      "アプリに入っている rootlore コマンドの検索が良くなりました。言葉を空白で分けて、多くの言葉に当たったノートを先頭にし、全角・半角やカタカナ・ひらがなの違いも同じに扱います。--sort new で更新が新しい順にもできます。",
      "ログイン画面と共有の画面に、利用規約とプライバシーポリシーへのリンクを足しました。公開したページには「問題を報告」を足しました。",
      "リンクで公開する機能を、書き込める権限のあるリポジトリを開いている人なら誰でも使えるようにしました。",
    ],
    en: [
      "The knowledge map on Home now has three views: Both, Folders, and Links. Folders get their own colors, and the app remembers the view you chose last.",
      "Opening a note's URL no longer says \"Page not found\" until GitHub has been checked. While it checks, you see \"Syncing with GitHub…\".",
      "Fixed \"Couldn't load\" appearing by mistake for a few seconds right after opening rootlore.app.",
      "Search in the rootlore command that comes with the app is better. It splits your words on spaces, puts notes that match more of them first, and treats full-width and half-width forms and katakana and hiragana alike. Use --sort new to put recently changed notes first.",
      "Added links to the Terms of Service and Privacy Policy on the sign-in screen and the sharing screen, and a \"Report abuse\" link on published pages.",
      "Anyone who has opened a repository they can write to can now use sharing by link.",
    ],
  },
  {
    version: "0.0.23",
    date: "2026-12-25",
    ja: [
      "リポジトリをつないだあとに、続けて「Obsidian のセットアップ」ができるようになりました。パソコンのフォルダとの同期を始めて、同じノートを Obsidian で開けます。設定の「Obsidian との連携」からも始められます。",
      "Mac で、初めて開いたときに「読み込んでいます…」のまま進まないことがある問題を修正しました。起動に時間がかかるときは、「再読み込み」のボタンが出ます。",
      "Windows で、Obsidian に登録済みの保管庫が「Obsidian で開く」で開かない問題を修正しました。",
      "小さい画面でも、アプリの窓が画面に収まるようになりました。",
    ],
    en: [
      "After you connect a repository, you can go on to \"Set up Obsidian\". It syncs your notes with a folder on your computer, so you can open the same notes in Obsidian. You can also start it from \"Work with Obsidian\" in Settings.",
      "On Mac, fixed the app sometimes staying on \"Loading…\" the first time you open it. If starting takes a while, a \"Reload\" button appears.",
      "On Windows, fixed \"Open in Obsidian\" not opening a vault that Obsidian already knows.",
      "The app window now fits on small screens.",
    ],
  },
  {
    version: "0.0.22",
    date: "2026-12-24",
    ja: [
      "リポジトリをまだつないでいないときに、Rootlore でできることを3画面で案内します。途中で閉じられ、設定の「使い方を見る」からいつでも見直せます。",
      "Windows で、アプリの起動中に開いた Rootlore のリンクが開かないことがある問題を修正しました。起動が終わると、そのノートが開きます。",
    ],
    en: [
      "If you haven't connected a repository yet, a three-screen introduction shows what you can do with Rootlore. You can skip it, and see it again anytime from \"See how it works\" in Settings.",
      "On Windows, fixed Rootlore links sometimes not opening when you clicked them while the app was starting. The note now opens once the app is ready.",
    ],
  },
  {
    version: "0.0.21",
    date: "2026-12-23",
    ja: [
      "ほかのアプリやサイトから Rootlore のノートのリンク（Web の URL）を開くと、このアプリで同じノートが開くようになります。Web 版の次の更新から使えます。ブラウザのタブはそのまま残り、アプリが開かないときはブラウザで読めます。",
      "リンクをアプリとブラウザのどちらで開くかは、Web 版の設定の「ノートのリンクの開き方」で選べます。設定はブラウザごとに保存されます。",
      "起動した直後に、エディタでエラーが起きることがある問題を修正しました。",
    ],
    en: [
      "Opening a Rootlore note link (a web URL) from another app or site will also open the note in this app, starting with the next update of the web version. The browser tab stays open, so you can read the note there if the app doesn't open.",
      "To choose whether links open in the app or the browser, go to Settings → Opening note links in the web version. The choice is saved for each browser.",
      "Fixed an error that could happen in the editor right after the app starts.",
    ],
  },
  {
    version: "0.0.20",
    date: "2026-12-16",
    ja: [
      "設定画面を見直しました。各欄にアイコンを付け、言語・テーマ・文字サイズは見本から選べます。選んでいるものにはチェックが付き、エラー報告はスイッチで切り替えます。",
      "AI アプリ（MCP）の設定で、長い説明を「使い方と許可」にたたみました。接続の許可画面では「読み取りだけを許可する」を「詳細設定」に入れ、ログイン中のアカウントを表示します。",
      "AI アプリ（MCP）の設定から、コネクタ用のアイコンをダウンロードできます。",
      "Obsidian と同期を始めるとき、取り込みの進み具合（件数と割合）が出ます。",
      "Windows で作れない、末尾が空白やドットの名前のノートも、その部分を外した名前で手元に置いて同期します。GitHub 側の名前は変わりません。",
      "ノート内の表を、枠線で区切るシンプルな見た目にしました。長い文字はセル内で折り返し、表は本文の幅いっぱいに広がります。",
    ],
    en: [
      "Redesigned the Settings screen. Each section has an icon, language, theme and text size are chosen from live previews, the selected choice shows a check, and error reporting is a switch.",
      "In the AI apps (MCP) settings, the long explanation is folded into \"How it works and permissions\". On the permission screen, \"Allow read-only access\" moves into \"Advanced settings\", and the signed-in account is shown.",
      "You can download the connector icon from the AI apps (MCP) settings.",
      "When you start Obsidian sync, you now see progress (a count and a percentage) while notes are brought in.",
      "On Windows, notes whose names end in a space or a dot are now synced under the name without it. Names on GitHub do not change.",
      "Tables in notes now use a simple full-border look. Long text wraps inside cells, and tables fill the width of the note.",
    ],
  },
  {
    version: "0.0.19",
    date: "2026-12-13",
    ja: [
      "Windows でも rootlore sync install が使えるようになりました。サインインすると、窓を出さずに裏で同期を続けます。rootlore sync uninstall か、アプリのアンインストールで止まります。設定の「Obsidian と同期」も Windows で使えます。",
      "Windows でアプリを更新したあと、自動起動している同期は新しい版で動き直します。",
      "Obsidian Sync から移る手順のガイドを加えました。",
      "Obsidian と同期の設定画面で、始める前に手元のフォルダと GitHub のノートを見比べられるようにしました。同じもの、片方だけにあるもの、内容が違うものの数と、始めたときの扱いを確かめてから始められます。",
      "GitHub のリポジトリが空のときは、README などを足すよう案内します。",
      "Obsidian 連携の画面の文言を分かりやすくしました。",
    ],
    en: [
      "rootlore sync install now works on Windows too. After you sign in, sync keeps running in the background without a window. rootlore sync uninstall or uninstalling the app stops it. Settings → Obsidian sync also works on Windows.",
      "After the app updates on Windows, sync that starts automatically restarts on the new version.",
      "Added a guide for moving from Obsidian Sync.",
      "The Obsidian sync setup screen now lets you compare your folder with the notes on GitHub before you start. You see how many notes are the same, only on one side, or different, and what starting does to each.",
      "When the GitHub repository is empty, Rootlore now tells you to add a file such as a README.",
      "Clearer wording on the Obsidian sync screen.",
    ],
  },
  {
    version: "0.0.18",
    date: "2026-12-12",
    ja: [
      "Windows 11（x64）版のアプリを公開しました。インストーラーで入れられ、新しい版が出ると自動で更新します。Windows 版はメニューバーを出さず、新規作成・検索・編集・設定は Ctrl キーのショートカットで使えます。",
      "Windows 版には rootlore コマンドが入っています。アプリを一度開くと、新しく開いたターミナルから rootlore で使えます。Windows のフォルダに置けない名前のノート（末尾が空白のものなど）は、そのノートだけ取り込まずに知らせます。",
      "Obsidian で使うフォルダを、GitHub のノートと同じ内容に保てるようにしました。rootlore sync で設定すると、裏で変更を送り合います。削除や名前の変更、添付ファイル、選んだ .obsidian/ の設定も同期します。",
      "Mac アプリの設定に「Obsidian と同期」を足しました。フォルダを選んで同期を始められ、「Obsidian で開く」でそのまま開けます。両方で同じノートを直したときは写しを残し、見比べられるように案内します。",
      "ノートの中の URL（` で囲んだものと、そのまま書いたもの）と、Vault の中のファイルの場所をリンクにしました。スマホでもタップで開けます。",
      "SVG の画像を、中身の文字ではなく画像として表示するようにしました。",
      "AI アプリから MCP でノートを書けるようにしました。書き込みは1回ごとに GitHub のコミットになり、読んだあとにノートが変わっていたら何も保存しません。つなぐときに「読むだけ」も選べます。",
      "CLI と MCP の返事に、そのノートを Web で開くリンクを添えるようにしました。",
      "rootlore append と rootlore write で、本文を --file でファイルから渡せるようにしました。",
      "ログインしていないときにノートの URL を開くと、ログインを案内し、ログインのあとそのノートに戻るようにしました。",
      "しばらく開いたままにしていると、ログインの更新に失敗して同期が止まることがある問題を直しました。",
      "CLI や AI アプリで足したノートを URL で開くと「見つかりません」になる問題を直しました。",
      "まだ GitHub につないでいないときに「GitHubに接続」を押すと、読み込み中のまま進まない問題を直しました。",
      "サイドバーのノート一覧から、名前で絞り込む欄をなくしました。ノートを探すときは検索を使ってください。",
    ],
    en: [
      "Rootlore is now available for Windows 11 (x64). Install it with the installer, and it updates itself when a new version comes out. The Windows app has no menu bar; use Ctrl shortcuts for New note, Search, Edit, and Settings.",
      "The Windows app includes the rootlore command. After you open the app once, new terminals can run rootlore. Notes whose names a Windows folder cannot hold (such as names ending in a space) are skipped one by one, with a message.",
      "You can now keep a folder for Obsidian in step with your notes on GitHub. Set it up with rootlore sync, and changes go both ways in the background, including deletions, renames, attachments, and the .obsidian/ settings you choose.",
      "The Mac app's Settings has a new Obsidian sync section. Choose a folder to start syncing and open it with Open in Obsidian. When the same note changed in both places, Rootlore keeps a copy and guides you through comparing them.",
      "URLs in notes, in backticks or written plainly, and paths of files in your vault are now links. On phones, tap to open them.",
      "SVG images now appear as images instead of their source text.",
      "AI apps can now write notes over MCP. Each write is one commit on GitHub, and nothing is saved if the note changed after the app read it. You can also choose read only when you connect.",
      "Replies from the CLI and MCP now include a link that opens the note on the web.",
      "rootlore append and rootlore write can now read the text from a file with --file.",
      "Opening a note's URL while signed out now asks you to sign in, then returns you to that note.",
      "Fixed syncing stopping after the app stayed open for a while, when renewing the sign-in failed.",
      "Fixed Page not found when opening, by URL, a note added from the CLI or an AI app.",
      "Fixed Connect to GitHub staying on Loading… before you connect.",
      "The sidebar note list no longer has the name filter box. Use Search to find notes.",
    ],
  },
  {
    version: "0.0.17",
    date: "2026-12-09",
    ja: [
      "ほかのパソコンやクラウドの AI アプリから、ノートを読めるようにしました。https://rootlore.app/mcp を AI アプリに足し、GitHub でサインインすると、選んだリポジトリのノートを検索して読めます（書き込みはできません）。",
      "設定に「AIアプリ（MCP）」を足しました。URL と、Claude Code・Codex に足すコマンドをコピーできます。Mac アプリでは、このパソコンの中だけで使う内蔵サーバーとの使い分けも書いてあります。",
      "読むときは、見出しや表、本文をクリックしても Markdown の記号が出ないようにしました。ノートの先頭の設定（frontmatter）は隠れ、タグなどがあればその表示になります。記号は編集のときだけ出ます。",
      "サイドバーの開け閉めが、なめらかに動くようにしました。動きを減らす設定にしていれば、すぐに開け閉めします。",
      "スマホでは、パスのコピー・編集・履歴・削除を右上の「…」にまとめました。",
      "Android にインストールした Rootlore で、画面の下のバーが暗い色になるようにしました。",
      "開発や自動テストのために、Mac アプリに環境変数 ROOTLORE_GITHUB_TOKEN を渡すと、キーチェーンを使わずにトークンでつなぐようにしました。ふだんの使い方は変わりません。",
    ],
    en: [
      "AI apps on other computers and in the cloud can now read your notes. Add https://rootlore.app/mcp to the AI app and sign in with GitHub to search and read notes in the repository you chose (read only).",
      "Settings has a new AI apps (MCP) section with the URL and copyable commands for Claude Code and Codex. In the Mac app, it also explains when to use the built-in server that works only on this computer.",
      "While reading, clicking a heading, table, or text no longer shows Markdown symbols, and the frontmatter at the top of a note is hidden, showing its tags or preview when it has them. Symbols appear only while editing.",
      "The sidebar now slides open and closed. With reduced motion turned on, it opens and closes at once.",
      "On phones, Copy path, Edit, History, and Delete are now together in the … menu at the top right.",
      "The bottom bar of Rootlore installed on Android is now dark.",
      "For development and automated checks, the Mac app connects with ROOTLORE_GITHUB_TOKEN instead of the Keychain when that environment variable is set. Nothing changes for everyday use.",
    ],
  },
  {
    version: "0.0.16",
    date: "2026-11-28",
    ja: [
      "rootlore link が出すリンクを開くと、Mac アプリでそのノートが開くようにしました。",
      "ノートの中の Mermaid の図を、図として表示するようにしました。幅の広い図は画面の幅に収まります。",
      "スマホでサイドバーを開いたときに、キーボードが出ないようにしました。フォルダはタップで開閉でき、外側をタップするとサイドバーが閉じます。",
      "オフライン用の仕組みが使えないブラウザで、起動時にエラーが出ていた問題を直しました。",
    ],
    en: [
      "Open a note in the Mac app from a link: links printed by rootlore link open that note in the app.",
      "Mermaid diagrams in notes now appear as diagrams, and wide diagrams shrink to fit the page width.",
      "On phones, opening the sidebar no longer brings up the keyboard; tap a folder to open or close it, and tap outside to close the sidebar.",
      "Fixed an error at startup in browsers where offline support is unavailable.",
    ],
  },
  {
    version: "0.0.15",
    date: "2026-11-18",
    ja: [
      "開いてから最初のページが出るまでの数秒間、空白の画面のままだったのを、読み込み中の印を出すようにしました。",
      ".base ファイルも、上のバーの「編集」で元のファイルを直して保存したり、「削除」で消したりできるようにしました。",
      "Mac アプリで、左のファイル一覧からドラッグしてファイルを別のフォルダに移せなかった問題を直しました。",
      "フォルダも、ドラッグで中身ごと別のフォルダへ移したり、名前を変えたりできるようにしました。",
      "左のファイル一覧を右クリックすると、開く・名前を変更・パスをコピー・ここに新しいノート・削除のメニューが出るようにしました。",
      "Mac アプリの「アップデートを確認」で最新だったとき、いまのバージョンも出すようにしました。",
    ],
    en: [
      "The few seconds before the first page opens now show a loading indicator instead of an empty screen.",
      ".base files can now be edited (Edit opens the source) and deleted from the top bar.",
      "Fixed dragging files to another folder in the sidebar of the Mac app.",
      "Folders can now be dragged into another folder, with everything inside, and renamed.",
      "Right-click a file or folder in the sidebar for Open, Rename, Copy path, New note here, and Delete.",
      "In the Mac app, Check for Updates now shows the current version when you're up to date.",
    ],
  },
  {
    version: "0.0.14",
    date: "2026-11-17",
    ja: [
      "GitHub でつないだあと、アプリを開き直したり更新したりすると、つながりが切れてノートが見えなくなる問題を直しました。開いたままでも、8時間ごとに切れていたのを自動でつなぎ直します。",
    ],
    en: [
      "Fixed the GitHub connection being lost, and notes disappearing from view, when the app reopened or updated. It also renews the connection on its own instead of dropping it every eight hours.",
    ],
  },
  {
    version: "0.0.13",
    date: "2026-11-17",
    ja: [
      "ノートの名前の横に「パスをコピー」を付けました。AI に「このノートのこと」と伝えるときに、vault の中の場所（フォルダは フォルダ名/）をそのまま貼れます。",
      "上のバーの「編集」の隣に「削除」を付けました。読み込んだあとに誰か（AI など）が書き換えていたら消さずに止めます。消したノートも GitHub の履歴から戻せます。",
      "左のサイドバーの検索の隣に「ここに新しいノート」を付けました。開いているノートと同じフォルダ（フォルダの一覧ならその中）に「無題のノート」を作って、すぐ開きます。",
      "ノートのタイトルを押すと、名前を変えられるようにしました。",
      "Mac アプリをトークンでつないだとき、保存・移動・削除ができなかった問題を直しました。",
    ],
    en: [
      "Added Copy path next to the note title. Paste the note's place in your vault (a folder ends with /) to tell an AI which note you mean.",
      "Added Delete next to Edit in the top bar. If someone (such as an AI) changed the note after it was loaded, it stops instead of deleting. Deleted notes can be restored from the GitHub history.",
      "Added New note here next to Search in the sidebar. It creates an untitled note in the open note's folder (or inside an open folder) and opens it.",
      "Click a note's title to rename it.",
      "Fixed saving, moving and deleting in the Mac app when it is connected with a token.",
    ],
  },
  {
    version: "0.0.12",
    date: "2026-11-17",
    ja: [
      "GitHub でつないだとき、ノートの中身が取り込めず、探しても何も見つからなかった問題を直しました。",
      "ブラウザでログインを済ませたら、すぐにアプリが前に出て「ログインしています…」と出るようにしました。開くまでの間も、読み込み中だと分かる印を出します。",
    ],
    en: [
      "Fixed notes not loading after connecting with GitHub, which left search with no results.",
      "After you sign in in the browser, the app comes to the front right away and shows that it is signing in. While it opens, a loading indicator shows it is still working.",
    ],
  },
  {
    version: "0.0.11",
    date: "2026-11-17",
    ja: [
      "GitHub でログインしてアプリに戻ったとき、アプリが落ちてつながらなかった問題を直しました。",
      "アプリの中で思わぬ失敗が起きても、アプリごと落ちずに、その操作だけを止めて続けるようにしました。",
      "アプリの中で受け止めた失敗も、設定の「エラーの報告」がオンのときは、直すために送るようにしました（ノートの中身やファイル名は送りません）。",
    ],
    en: [
      "Fixed a crash right after signing in with GitHub, which left the app unconnected.",
      "If something unexpected fails inside the app, only that action stops; the app keeps running.",
      "Failures the app catches are now reported too when Error reports is on in Settings (never note contents or file names).",
    ],
  },
  {
    version: "0.0.10",
    date: "2026-11-17",
    ja: [
      "開いている間も2時間おきに新しい版を確かめ、見つかったら裏で受け取って、次に開いたときに新しくなるようにしました。",
      "新しい版を初めて開いたとき、この「アップデート履歴」で変更点を知らせるようにしました。Rootlore メニューからも開けます。",
    ],
    en: [
      "While Rootlore is open, it checks for a new version every two hours, downloads it in the background, and uses it the next time you open the app.",
      "The first time you open a new version, this Update History shows what changed. You can also open it from the Rootlore menu.",
    ],
  },
  {
    version: "0.0.9",
    date: "2026-11-17",
    ja: [
      "「アップデートを確認…」を Rootlore メニューの「Rootlore について」の下に移しました。",
      "GitHub の Issue など新しいウィンドウで開くリンクを、いつものブラウザで開くようにしました。",
      "更新の配布場所を tanakaisworking/rootlore のリリースに移しました。",
    ],
    en: [
      "Check for Updates… moved to the Rootlore menu, under About Rootlore.",
      "Links that open a new window, such as GitHub issues, now open in your default browser.",
      "Updates now come from the releases of tanakaisworking/rootlore.",
    ],
  },
  {
    version: "0.0.8",
    date: "2026-11-17",
    ja: [
      "rootlore コマンドをアプリに入れました。アプリを開くと ~/.local/bin/rootlore から使えるようになり（そこにほかの rootlore がないとき）、アプリの更新で一緒に新しくなります。",
      "ノートを開いたときの読むだけの表示で、先頭の見出しの ## とフロントマターの --- を出さないようにしました。",
    ],
    en: [
      "The app now includes the rootlore command. Opening the app makes it available as ~/.local/bin/rootlore (when nothing else is there), and app updates keep it up to date.",
      "When you open a note to read, the first heading's ## and the frontmatter's --- lines are hidden.",
    ],
  },
];

export const RELEASE_NOTES_URL = "https://github.com/tanakaisworking/rootlore/releases";
const SEEN_KEY = "rootlore-seen-release";

/** "0.0.10" と "0.0.9" を数として比べる。読めない版は 0 として扱う */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

/**
 * 知らせる版（まだ見ていない新しい版）。なければ undefined。
 * 初めて開いた端末は、知らせずに今の版を覚えるだけにする（入れた直後に履歴を出さない）
 */
export function releaseToAnnounce(
  storage: Pick<Storage, "getItem" | "setItem"> | undefined,
  latest = releases[0]?.version,
): string | undefined {
  if (!storage || !latest) return undefined;
  let seen: string | null;
  try {
    seen = storage.getItem(SEEN_KEY);
  } catch {
    return undefined;
  }
  if (seen && compareVersions(latest, seen) <= 0) return undefined;
  try {
    storage.setItem(SEEN_KEY, latest);
  } catch {
    return undefined;
  }
  return seen ? latest : undefined;
}
