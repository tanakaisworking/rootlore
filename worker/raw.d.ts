// テストが共通の表（docs/*.txt）を文字列として読む（Vite の ?raw）
declare module "*?raw" {
  const text: string;
  export default text;
}
