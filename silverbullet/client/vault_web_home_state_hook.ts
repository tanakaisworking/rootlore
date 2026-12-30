// vault-web: ホームと統計タブが、vault_web_home.ts の中身（homeState）の変わりを画面に伝える。
import { useEffect, useState } from "preact/hooks";
import { getHomeState, type HomeState, subscribeHome } from "./vault_web_home.ts";

export function useHomeState(): HomeState {
  const [state, setState] = useState(getHomeState());
  useEffect(() => subscribeHome(() => setState(getHomeState())), []);
  return state;
}
