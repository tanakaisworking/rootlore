/**
 * vault-web: 左サイドバーがドロワーとして本文に重なっているとき、本文のページが
 * 変わったらサイドバーを閉じるかどうかの判定。
 *
 * ボタンごとに閉じる処理を書かず、「開いているページが変わった」という結果だけを
 * 見る。ファイル一覧・タイムライン・ホーム・設定・新規作成など、ページを切り替える
 * 操作はすべてこの経路に乗るので、新しいボタンが増えても漏れない。
 * フォルダや見出しの開閉はページを変えないので、閉じない。
 */
export function shouldCloseSidebarOnPageChange(opts: {
  previousPath: string | undefined;
  currentPath: string | undefined;
  narrowScreen: boolean;
  sidebarOpen: boolean;
}): boolean {
  const { previousPath, currentPath, narrowScreen, sidebarOpen } = opts;
  // 起動直後の最初のページ表示（previousPath なし）では閉じない
  if (previousPath === undefined || currentPath === undefined) return false;
  return narrowScreen && sidebarOpen && previousPath !== currentPath;
}
