// 本番と同じ作り（Service Worker がノートを GitHub から取る）の画面を、手元のサーバーで動かす。
// ビルドした画面（リポジトリの dist/）を配り、GitHub の返事は、遅らせたり失敗させたりできる。先に根で npm run build をしておく
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";

const dist = path.resolve("../dist");
const types: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".md": "text/markdown",
};

export type NoteServer = Awaited<ReturnType<typeof startNoteServer>>;

export async function startNoteServer(files: Record<string, string>) {
  const state = {
    /** GitHub にあるファイル */
    files,
    /** ファイル一覧の返事を遅らせる時間 */
    delay: 0,
    /** ファイル一覧の返事。ok のほかは失敗 */
    tree: "ok" as "ok" | "drop" | "limit" | "forbidden" | "signed-out",
    treeRequests: 0,
    reports: [] as string[],
  };
  // blob の SHA の代わり。名前と中身で決まればよい
  const shaOf = (name: string) =>
    Buffer.from(name + "\0" + state.files[name]).toString("hex").padEnd(40, "0").slice(-40);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const name = decodeURIComponent(url.pathname);
    const json = (body: unknown, status = 200, headers = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
      res.end(JSON.stringify(body));
    };
    let body = "";
    for await (const chunk of req) body += chunk;
    if (name.endsWith("/api/errors")) {
      state.reports.push(body);
      return json({});
    }
    if (name === "/v/.config") {
      return json({
        connected: true,
        spaceFolderPath: "github:o/r",
        spaceName: "r",
        indexPage: "ホーム",
        readOnly: true,
        disableServiceWorker: false,
        githubRepo: { owner: "o", repo: "r", branch: "main" },
        disableSpaceStyle: true,
        disablePlugs: true,
      });
    }
    if (name.startsWith("/v/api/gh/repos/o/r/git/trees/")) {
      state.treeRequests++;
      await new Promise((resolve) => setTimeout(resolve, state.delay));
      if (state.tree === "drop") return req.socket.destroy();
      if (state.tree === "limit") return json({ message: "API rate limit exceeded" }, 403, { "X-RateLimit-Remaining": "0" });
      if (state.tree === "forbidden") return json({ message: "Not Found" }, 404);
      if (state.tree === "signed-out") return json({ error: "login" }, 401);
      const tree = Object.keys(state.files).map((file) => ({ path: file, type: "blob", sha: shaOf(file), size: Buffer.byteLength(state.files[file]) }));
      const etag = '"' + Buffer.from(tree.map((t) => t.sha).join()).toString("base64").slice(-40) + tree.length + '"';
      if (req.headers["if-none-match"] === etag) return res.writeHead(304).end();
      return json({ truncated: false, tree }, 200, { ETag: etag });
    }
    if (name === "/v/api/gh/graphql") {
      const { shas } = JSON.parse(body) as { shas: string[] };
      const blobs = shas.map((sha, i) => {
        const text = state.files[Object.keys(state.files).find((file) => shaOf(file) === sha)!];
        return ["b" + i, { text, isBinary: false, isTruncated: false, byteSize: Buffer.byteLength(text) }];
      });
      return json({ data: { repository: Object.fromEntries(blobs) } });
    }
    if (name.startsWith("/v/api/")) return json([], 200);
    if (name.startsWith("/.auth")) return res.writeHead(200, { "Content-Type": "text/html" }).end("<h1>Sign-in page</h1>");
    // Worker と同じ: 標準ライブラリだけを配り、ノートには 404 を返す
    let file = name.replace(/^\/v\//, "").replace(/^\.fs\/Library\/Std\//, "_base_fs/Library/Std/");
    if (file === ".fs" || file.startsWith(".fs/")) return res.writeHead(404).end("Not found");
    if (req.headers["sec-fetch-mode"] === "navigate") file = "index.html";
    try {
      const data = await readFile(path.join(dist, file));
      res.writeHead(200, { "Content-Type": types[path.extname(file)] ?? "application/octet-stream" }).end(data);
    } catch {
      res.writeHead(404).end("Not found");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(state, {
    url: "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v/",
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  });
}
