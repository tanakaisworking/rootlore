// vault-web: 設定の表示タブの「ファイル一覧に最終更新を表示」。この端末の localStorage に残す（既定はオン。vault には書かない）。
// 変えたら vw-file-times-setting を投げ、開いているサイドバーがその場で切り替わる。

const settingKey = "vw-file-times";
export const fileTimesSettingEvent = "vw-file-times-setting";

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function readFileTimesSetting(store: Pick<Storage, "getItem"> | undefined): boolean {
  try {
    return store?.getItem(settingKey) !== "off";
  } catch {
    return true;
  }
}

export function fileTimesEnabled(): boolean {
  return readFileTimesSetting(storage());
}

export function saveFileTimesSetting(on: boolean): void {
  try {
    if (on) storage()?.removeItem(settingKey);
    else storage()?.setItem(settingKey, "off");
  } catch {
    // 保存できないブラウザでは、この読み込みの間だけ切り替える
  }
  globalThis.dispatchEvent?.(new CustomEvent(fileTimesSettingEvent, { detail: on }));
}

