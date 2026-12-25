// vault-web: ノートが「無い」と確かめられたことを、GitHub を読む側（Service Worker）から画面まで伝える。
// 同じ 404 でも、Worker が /.fs に返すもの（Service Worker がまだ答えられないとき）は、確かめた結果ではない。
// GitHub の最新の一覧で確かめたときだけ印を付け、画面（content_manager.ts）は、印のあるときだけ「無い」と言う。
import { notFoundError } from "@silverbulletmd/silverbullet/constants";

const header = "X-Rootlore-Missing";

/** GitHub の最新の一覧に無かった。message は notFoundError と同じなので、ほかの呼び出し側では今までどおり扱われる */
export class ConfirmedMissingError extends Error {
  /** folderFiles は、同じ名前のフォルダがあるときの中身。端末の一覧にまだ無いフォルダも開けるようにする */
  constructor(readonly folderFiles: string[] = []) {
    super(notFoundError.message);
  }
}

/** Service Worker の答え */
export function missingResponse(e: unknown): Response {
  if (!(e instanceof ConfirmedMissingError)) {
    return new Response(notFoundError.message, { status: 404 });
  }
  return new Response(JSON.stringify(e.folderFiles), { status: 404, headers: { [header]: "confirmed" } });
}

/** 画面が 404 を受け取ったときに投げるもの */
export async function missingError(res: Response): Promise<Error> {
  if (res.headers.get(header) !== "confirmed") return notFoundError;
  return new ConfirmedMissingError(await res.json());
}
