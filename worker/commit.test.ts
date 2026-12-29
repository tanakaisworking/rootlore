import { afterEach, describe, expect, test, vi } from "vitest";
import {
  commitFiles,
  commitHeadline,
  commitMutation,
  gitBlobSha,
  handleCommit,
  headQuery,
  isConflictCopy,
  isSkillLinkPath,
  isSkillLinkTarget,
  isSkillPath,
  isWritablePath,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  parseCommitRequest,
} from "./commit";
import { MAX_BINARY_BYTES, MAX_REQUEST_BYTES } from "./file_rules";

const repo = { owner: "me", repo: "notes" };
const shaA = "a".repeat(40);
const shaB = "b".repeat(40);
const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("isWritablePath", () => {
  test.each(["a.md", "日記/2026-11-03.md", "a b/c.md", ".claude/skills/okf/SKILL.md", "Notes/一覧.base"])(
    "allows %s",
    (path) => {
      expect(isWritablePath(path)).toBe(true);
    },
  );
  test.each([
    "",
    "a.png",
    "a.base.png",
    ".obsidian/x.base",
    "Library/Std/Rootlore/Demo/ja/デモ/一覧.base",
    "/a.md",
    "a//b.md",
    "../a.md",
    "a/../b.md",
    ".obsidian/x.md",
    "a/.git/x.md",
    "Library/Std/Config.md",
    "a\\b.md",
    "a\nb.md",
    "C:x.md",
    // スキルでも、SKILL.md 以外と id の形が違うものは書かない
    ".claude/skills/okf/notes.md",
    ".claude/skills/okf/scripts/run.md",
    ".claude/skills/OKF/SKILL.md",
    ".claude/skills/okf--x/SKILL.md",
    ".agents/skills/okf",
  ])("refuses %j", (path) => {
    expect(isWritablePath(path)).toBe(false);
  });
});

describe("skill paths", () => {
  test("the body is .claude/skills/<id>/SKILL.md", () => {
    expect(isSkillPath(".claude/skills/okf/SKILL.md")).toBe(true);
    expect(isSkillPath(".claude/skills/okf/README.md")).toBe(false);
    expect(isSkillPath(".claude/skills/okf")).toBe(false);
  });
  test("the link is .agents/skills/<id>", () => {
    expect(isSkillLinkPath(".agents/skills/okf")).toBe(true);
    expect(isSkillLinkPath(".agents/skills/okf/SKILL.md")).toBe(false);
    expect(isSkillLinkPath(".claude/skills/okf")).toBe(false);
  });
  test("the link may only point at the same id under .claude/skills", () => {
    expect(isSkillLinkTarget(".agents/skills/okf", "../../.claude/skills/okf")).toBe(true);
    expect(isSkillLinkTarget(".agents/skills/okf", "../../.claude/skills/other")).toBe(false);
    expect(isSkillLinkTarget(".agents/skills/okf", ".claude/skills/okf")).toBe(false);
    expect(isSkillLinkTarget(".agents/skills/okf", "../../../etc/passwd")).toBe(false);
  });
});

test("only conflict copies can be deleted", () => {
  expect(isConflictCopy("日記/買い物.conflicted-20261104-153000.md")).toBe(true);
  expect(isConflictCopy("日記/買い物.md")).toBe(false);
  expect(isConflictCopy(".git/x.conflicted-1.md")).toBe(false);
});

describe("parseCommitRequest", () => {
  const file = { path: "a.md", content: b64("hi"), baseSha: shaA };
  test("accepts new and existing files", () => {
    expect(parseCommitRequest({ files: [file, { path: "b.md", content: "", baseSha: null }] })).toEqual({
      files: [file, { path: "b.md", content: "", baseSha: null }],
      symlinks: [],
      deletions: [],
    });
  });
  test("accepts a message and the deletion of a conflict copy", () => {
    const deletion = { path: "a.conflicted-20261104-153000.md", baseSha: shaB };
    expect(parseCommitRequest({ files: [file], deletions: [deletion], message: " 食い違いを直す " })).toEqual({
      files: [file],
      symlinks: [],
      deletions: [deletion],
      message: "食い違いを直す",
    });
  });
  test("accepts a skill body and its symlink in one request", () => {
    const skill = { path: ".claude/skills/okf/SKILL.md", content: b64("---\nname: okf\n---\n"), baseSha: null };
    const link = { path: ".agents/skills/okf", target: "../../.claude/skills/okf", baseSha: null };
    expect(parseCommitRequest({ files: [skill], symlinks: [link] })).toEqual({
      files: [skill],
      symlinks: [link],
      deletions: [],
    });
  });
  test.each([
    ["no files", { files: [] }],
    ["a duplicate path", { files: [file, file] }],
    ["a bad path", { files: [{ ...file, path: ".git/config.md" }] }],
    ["a bad SHA", { files: [{ ...file, baseSha: "HEAD" }] }],
    ["non-base64 content", { files: [{ ...file, content: "not base64!" }] }],
    ["too large a file", { files: [{ ...file, content: "A".repeat(((MAX_FILE_BYTES + 3) / 3) * 4) }] }],
    ["deleting a note", { files: [file], deletions: [{ path: "b.md", baseSha: shaA }] }],
    ["deleting without a SHA", { files: [file], deletions: [{ path: "b.conflicted-1.md", baseSha: null }] }],
    ["writing and deleting one path", { files: [{ ...file, path: "a.conflicted-1.md" }], deletions: [{ path: "a.conflicted-1.md", baseSha: shaA }] }],
    ["a multi-line message", { files: [file], message: "a\nb" }],
    ["an empty message", { files: [file], message: "  " }],
    ["not an object", "x"],
    // symlink はスキルの写しだけ。指す先も同じ id に限る
    ["a link outside .agents/skills", { files: [file], symlinks: [{ path: "okf", target: "../../.claude/skills/okf", baseSha: null }] }],
    ["a link to another id", { files: [file], symlinks: [{ path: ".agents/skills/okf", target: "../../.claude/skills/other", baseSha: null }] }],
    ["a link with a bad SHA", { files: [file], symlinks: [{ path: ".agents/skills/okf", target: "../../.claude/skills/okf", baseSha: "HEAD" }] }],
    ["a file and a link on one path", { files: [{ ...file, path: ".claude/skills/okf/SKILL.md" }], symlinks: [{ path: ".claude/skills/okf/SKILL.md", target: "../../.claude/skills/okf", baseSha: null }] }],
  ])("refuses %s", (_, body) => {
    expect(parseCommitRequest(body)).toBeNull();
  });
});

/** n バイトの base64（中身は 0） */
const zeros = (bytes: number) => btoa("\0".repeat(bytes));

describe("parseCommitRequest: attachments, .canvas and .obsidian/", () => {
  test("the helper makes base64 of the given size", () => {
    expect(atob(zeros(1)).length).toBe(1);
    expect(atob(zeros(2)).length).toBe(2);
    expect(atob(zeros(3)).length).toBe(3);
  });
  test("accepts an image up to 10MB and a .canvas", () => {
    const image = { path: "画像/a.png", content: zeros(MAX_BINARY_BYTES), baseSha: null };
    expect(parseCommitRequest({ files: [image] })?.files).toEqual([image]);
    const canvas = { path: "board.canvas", content: b64("{}"), baseSha: shaA };
    expect(parseCommitRequest({ files: [canvas] })?.files).toEqual([canvas]);
  });
  test.each([
    ["an image over 10MB", { files: [{ path: "a.png", content: zeros(MAX_BINARY_BYTES + 1), baseSha: null }] }],
    ["a .canvas over 1MB", { files: [{ path: "a.canvas", content: zeros(MAX_FILE_BYTES + 1), baseSha: null }] }],
    ["two images over 10MB in total", { files: [
      { path: "a.png", content: zeros(MAX_TOTAL_BYTES / 2), baseSha: null },
      { path: "b.png", content: zeros(MAX_TOTAL_BYTES / 2 + 1), baseSha: null },
    ] }],
    ["an unsupported type", { files: [{ path: "a.txt", content: "", baseSha: null }] }],
    ["an excluded name", { files: [{ path: "~$a.pdf", content: "", baseSha: null }] }],
    [".obsidian/ without obsidianConfig", { files: [{ path: ".obsidian/app.json", content: b64("{}"), baseSha: null }] }],
    ["a non-boolean obsidianConfig", { obsidianConfig: "yes", files: [{ path: "a.md", content: "", baseSha: null }] }],
    ["workspace.json even with obsidianConfig", { obsidianConfig: true, files: [{ path: ".obsidian/workspace.json", content: "", baseSha: null }] }],
    ["deleting an attachment", { files: [{ path: "a.md", content: "", baseSha: null }], deletions: [{ path: "a.png", baseSha: shaA }] }],
    ["deleting .obsidian/ settings with obsidianConfig", { obsidianConfig: true, files: [{ path: "a.md", content: "", baseSha: null }], deletions: [{ path: ".obsidian/app.json", baseSha: shaA }] }],
  ])("refuses %s", (_, body) => {
    expect(parseCommitRequest(body)).toBeNull();
  });
  test("accepts the .obsidian/ allowlist only with obsidianConfig, and main.js up to 10MB", () => {
    const settings = { path: ".obsidian/app.json", content: b64("{}"), baseSha: null };
    const plugin = { path: ".obsidian/plugins/dataview/main.js", content: zeros(MAX_BINARY_BYTES), baseSha: null };
    // 返す形は obsidianConfig の有無で変わらない（欄は増やさない）
    expect(parseCommitRequest({ obsidianConfig: true, files: [settings] })).toEqual({ files: [settings], symlinks: [], deletions: [] });
    expect(parseCommitRequest({ obsidianConfig: true, files: [plugin] })?.files).toEqual([plugin]);
    expect(parseCommitRequest({ obsidianConfig: true, files: [{ ...plugin, content: zeros(MAX_BINARY_BYTES + 1) }] })).toBeNull();
    expect(parseCommitRequest({ obsidianConfig: false, files: [settings] })).toBeNull();
  });
  test("an old request gives the same result with obsidianConfig: false", () => {
    const body = { files: [{ path: "a.md", content: b64("hi"), baseSha: shaA }], deletions: [{ path: "a.conflicted-1.md", baseSha: shaB }], message: "x" };
    expect(parseCommitRequest({ ...body, obsidianConfig: false })).toEqual(parseCommitRequest(body));
  });
});

describe("gitBlobSha", () => {
  test("matches git hash-object", async () => {
    expect(await gitBlobSha(b64("hello\n"))).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
    expect(await gitBlobSha("")).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    // バイナリ（UTF-8 として読めないバイト）: printf '\x89PNG\r\n\x1a\n\x00\xff' | git hash-object --stdin
    expect(await gitBlobSha(btoa("\x89PNG\r\n\x1a\n\x00\xff"))).toBe("e7de5812c620aa459241e9e102a064943c743f28");
  });
  test("is fast enough for a 10MB attachment", async () => {
    const content = zeros(MAX_BINARY_BYTES);
    const started = performance.now();
    expect(await gitBlobSha(content)).toMatch(/^[0-9a-f]{40}$/);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

test("commitHeadline names the first note", () => {
  expect(commitHeadline(["日記/買い物.md"])).toBe("Rootlore: 買い物");
  expect(commitHeadline(["a.md", "b.md", "c.md"])).toBe("Rootlore: a ほか2件");
});

test("headQuery passes paths as variables, not inside the query", () => {
  const built = headQuery(repo, "main", ['x") { oid } evil: file(path: "y.md']);
  expect(built.query).not.toContain("evil");
  expect(built.variables).toMatchObject({ owner: "me", name: "notes", ref: "refs/heads/main" });
});

function githubMock(handlers: ((body: any) => unknown)[]) {
  const bodies: any[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      bodies.push(body);
      return Response.json(handlers.shift()!(body));
    }),
  );
  return bodies;
}

const files = [
  { path: "a.md", content: b64("new a"), baseSha: shaA },
  { path: "new.md", content: b64("new"), baseSha: null },
];
/** GitHub が「ない」ファイルに付けるエラー */
const notFound = (field: string) => ({
  type: "NOT_FOUND",
  path: ["repository", "ref", "target", field],
  message: "Could not resolve file for path 'x'.",
});
/** 1件目（a.md）の版が a、2件目（new.md）は GitHub にない。count は送ったファイルの数 */
const head = (oid: string, a: string | null, count = 2) => ({
  data: { repository: { ref: { target: { oid, f0: a && { oid: a, type: "blob" }, ...(count > 1 ? { f1: null } : {}) } } } },
  errors: [...(a ? [] : [notFound("f0")]), ...(count > 1 ? [notFound("f1")] : [])],
});

function restMock(routes: Record<string, (body: any) => unknown>) {
  const calls: { method: string; path: string; body: any }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      const path = url.replace("https://api.github.com", "");
      const body = init.body ? JSON.parse(init.body as string) : undefined;
      calls.push({ method, path, body });
      const handler = routes[`${method} ${path}`];
      if (!handler) return new Response("", { status: 404 });
      return Response.json(handler(body));
    }),
  );
  return calls;
}

const skillFile = {
  path: ".claude/skills/okf/SKILL.md",
  content: b64("---\nname: okf\n---\n"),
  baseSha: null,
};
const skillLink = { path: ".agents/skills/okf", target: "../../.claude/skills/okf", baseSha: null };

test("a skill and its symlink go through the Git Data API, with mode 120000", async () => {
  const calls = restMock({
    "POST /graphql": () => head("c1", null, 2),
    "GET /repos/me/notes/git/commits/c1": () => ({ tree: { sha: "t1" } }),
    "POST /repos/me/notes/git/blobs": (body) => ({ sha: body.content === skillFile.content ? "b1" : "b2" }),
    "POST /repos/me/notes/git/trees": () => ({ sha: "t2" }),
    "POST /repos/me/notes/git/commits": () => ({ sha: "c2" }),
    "PATCH /repos/me/notes/git/refs/heads/main": () => ({}),
  });
  const outcome = await commitFiles("t", repo, "main", {
    files: [skillFile],
    symlinks: [skillLink],
    deletions: [],
  });
  expect(outcome).toMatchObject({ status: "committed", commit: "c2" });
  const tree = calls.find((call) => call.path === "/repos/me/notes/git/trees")!;
  expect(tree.body.base_tree).toBe("t1");
  expect(tree.body.tree).toEqual([
    { path: skillFile.path, mode: "100644", type: "blob", sha: "b1" },
    { path: skillLink.path, mode: "120000", type: "blob", sha: "b2" },
  ]);
  // symlink の中身は、指す先の文字列そのもの
  const blobs = calls.filter((call) => call.path === "/repos/me/notes/git/blobs");
  expect(atob(blobs[1]!.body.content)).toBe(skillLink.target);
  const commit = calls.find((call) => call.method === "POST" && call.path === "/repos/me/notes/git/commits")!;
  expect(commit.body.parents).toEqual(["c1"]);
  expect(commit.body.tree).toBe("t2");
  expect(commit.body.message).toContain("Rootlore: SKILL");
});

test("a skill already on GitHub is a conflict, and nothing is written", async () => {
  const calls = restMock({ "POST /graphql": () => head("c1", shaA, 1) });
  const outcome = await commitFiles("t", repo, "main", {
    files: [{ ...skillFile, baseSha: null }],
    symlinks: [],
    deletions: [],
  });
  expect(outcome).toEqual({ status: "conflict", conflicts: [{ path: skillFile.path, sha: shaA }] });
  expect(calls).toHaveLength(1);
});

test("commits when every file is still at its base", async () => {
  const bodies = githubMock([
    () => head("c1", shaA),
    () => ({ data: { createCommitOnBranch: { commit: { oid: "c2" } } } }),
  ]);
  const outcome = await commitFiles("t", repo, "main", { files, deletions: [] });
  // 書いたファイルの版は、送った本文から計算する（git hash-object と同じ）
  expect(outcome).toEqual({
    status: "committed",
    commit: "c2",
    files: [{ path: "a.md", sha: "a5fa93545312bc17d79136900d84395693d5c80b" }, { path: "new.md", sha: "3e5126c4e761fd09582fc517918a1601b218dff0" }],
  });
  const input = bodies[1].variables.input;
  expect(input.expectedHeadOid).toBe("c1");
  expect(input.branch).toEqual({ repositoryNameWithOwner: "me/notes", branchName: "main" });
  expect(input.fileChanges.additions).toEqual([
    { path: "a.md", contents: b64("new a") },
    { path: "new.md", contents: b64("new") },
  ]);
  expect(input.message.headline).toBe("Rootlore: a ほか1件");
});

describe("beforeSend（新しく作る場所に残った公開を、コミットを送る前に止める）", () => {
  const committed = () => ({ data: { createCommitOnBranch: { commit: { oid: "c2" } } } });

  test("GitHub の今の状態を確かめたあと、コミットを送る前に、新しく作るファイルのパスだけで呼ぶ", async () => {
    const order: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(init.body as string);
        order.push(body.query.includes("createCommitOnBranch") ? "commit" : "check");
        return Response.json(body.query.includes("createCommitOnBranch") ? committed() : head("c1", shaA));
      }),
    );
    const beforeSend = vi.fn(async (paths: string[]) => void order.push("before:" + paths.join(",")));
    const outcome = await commitFiles("t", repo, "main", { files, deletions: [] }, beforeSend);
    expect(outcome.status).toBe("committed");
    // 編集する a.md（baseSha あり）は渡さない。新しく作る new.md だけ
    expect(order).toEqual(["check", "before:new.md", "commit"]);
  });

  test("新しく作るファイルが無い保存（編集だけ）では呼ばない", async () => {
    githubMock([() => head("c1", shaA, 1), committed]);
    const beforeSend = vi.fn(async () => {});
    await commitFiles("t", repo, "main", { files: [files[0]!], deletions: [] }, beforeSend);
    expect(beforeSend).not.toHaveBeenCalled();
  });

  test("食い違い（その場所に今ファイルがある）で保存しないときは呼ばない", async () => {
    githubMock([() => ({ data: { repository: { ref: { target: { oid: "c1", f0: { oid: shaB, type: "blob" }, f1: { oid: shaA, type: "blob" } } } } } })]);
    const beforeSend = vi.fn(async () => {});
    const outcome = await commitFiles("t", repo, "main", { files, deletions: [] }, beforeSend);
    expect(outcome.status).toBe("conflict");
    expect(beforeSend).not.toHaveBeenCalled();
  });

  test("止める処理が投げても、保存は続く", async () => {
    githubMock([() => head("c1", shaA), committed]);
    const outcome = await commitFiles("t", repo, "main", { files, deletions: [] }, async () => {
      throw new Error("R2 down");
    });
    expect(outcome.status).toBe("committed");
  });

  test("ブランチが動いて確かめ直すときは、確かめ直したあとにも呼ぶ（そのあいだに作られた公開も止める）", async () => {
    githubMock([
      () => head("c1", shaA),
      () => ({ errors: [{ message: 'Expected branch to point to "c1" but it did not. Pull and try again.' }] }),
      () => head("c3", shaA),
      committed,
    ]);
    const beforeSend = vi.fn(async () => {});
    await commitFiles("t", repo, "main", { files, deletions: [] }, beforeSend);
    expect(beforeSend).toHaveBeenCalledTimes(2);
  });
});

test("returns conflicts without committing when GitHub has moved on", async () => {
  const bodies = githubMock([
    () => ({ data: { repository: { ref: { target: { oid: "c1", f0: { oid: shaB, type: "blob" }, f1: { oid: shaA, type: "blob" } } } } } }),
  ]);
  const outcome = await commitFiles("t", repo, "main", { files, deletions: [] });
  expect(outcome).toEqual({
    status: "conflict",
    conflicts: [{ path: "a.md", sha: shaB }, { path: "new.md", sha: shaA }],
  });
  expect(bodies).toHaveLength(1);
});

test("a note deleted on GitHub is a conflict with no SHA", async () => {
  githubMock([() => head("c1", null, 1)]);
  const outcome = await commitFiles("t", repo, "main", { files: [files[0]!], deletions: [] });
  expect(outcome).toEqual({ status: "conflict", conflicts: [{ path: "a.md", sha: null }] });
});

test("checks again when the branch moved between the check and the commit", async () => {
  githubMock([
    () => head("c1", shaA),
    () => ({ errors: [{ message: 'Expected branch to point to "c1" but it did not. Pull and try again.' }] }),
    () => head("c3", shaA),
    () => ({ data: { createCommitOnBranch: { commit: { oid: "c4" } } } }),
  ]);
  const outcome = await commitFiles("t", repo, "main", { files, deletions: [] });
  expect(outcome.status).toBe("committed");
});

test("a NOT_FOUND for another kind of field is not taken as a missing note", async () => {
  const bodies = githubMock([
    () => ({ ...head("c1", shaA), errors: [notFound("f1"), { ...notFound("f1"), path: ["repository", "ref"] }] }),
  ]);
  await expect(commitFiles("t", repo, "main", { files, deletions: [] })).rejects.toThrow();
  expect(bodies).toHaveLength(1);
});

test("an empty field without a NOT_FOUND is not taken as a missing note", async () => {
  const bodies = githubMock([() => ({ ...head("c1", shaA), errors: [] })]);
  await expect(commitFiles("t", repo, "main", { files, deletions: [] })).rejects.toThrow("new.md came back empty");
  expect(bodies).toHaveLength(1);
});

test("does not commit when the check came back only partly", async () => {
  // 新しいノートの欄が null でも、エラーが付いていれば「GitHub にない」とはみなさない
  const bodies = githubMock([
    () => ({ ...head("c1", shaA), errors: [{ message: "Something went wrong while executing your query." }] }),
  ]);
  await expect(commitFiles("t", repo, "main", { files, deletions: [] })).rejects.toThrow("Something went wrong");
  expect(bodies).toHaveLength(1);
  // 欄そのものが返ってこなかったときも同じ
  const missing = githubMock([() => ({ data: { repository: { ref: { target: { oid: "c1", f0: { oid: shaA, type: "blob" } } } } } })]);
  await expect(commitFiles("t", repo, "main", { files, deletions: [] })).rejects.toThrow("new.md was not returned");
  expect(missing).toHaveLength(1);
});

test("a commit that was made counts as saved even if GitHub adds an error", async () => {
  // 失敗と返すと、CLI の append を再実行したときに同じ本文が二重に足される
  githubMock([
    () => head("c1", shaA),
    () => ({ data: { createCommitOnBranch: { commit: { oid: "c2" } } }, errors: [{ message: "Something went wrong" }] }),
  ]);
  const outcome = await commitFiles("t", repo, "main", { files, deletions: [] });
  expect(outcome).toMatchObject({ status: "committed", commit: "c2" });
});

test("deletes a conflict copy in the same commit, checking its SHA too", async () => {
  const copy = { path: "a.conflicted-20261104-153000.md", baseSha: shaB };
  const bodies = githubMock([
    () => ({ data: { repository: { ref: { target: { oid: "c1", f0: { oid: shaA, type: "blob" }, f1: { oid: shaB, type: "blob" } } } } } }),
    () => ({ data: { createCommitOnBranch: { commit: { oid: "c2" } } } }),
  ]);
  const outcome = await commitFiles("t", repo, "main", { files: [files[0]!], deletions: [copy], message: "直した" });
  expect(outcome).toEqual({ status: "committed", commit: "c2", files: [{ path: "a.md", sha: "a5fa93545312bc17d79136900d84395693d5c80b" }] });
  expect(bodies[0].variables).toMatchObject({ p0: "a.md", p1: copy.path });
  const input = bodies[1].variables.input;
  expect(input.fileChanges.deletions).toEqual([{ path: copy.path }]);
  expect(input.message.headline).toBe("直した");
  expect(bodies[1].variables).not.toHaveProperty("p1");
});

test("a conflict copy changed since it was read is a conflict", async () => {
  const copy = { path: "a.conflicted-1.md", baseSha: shaB };
  githubMock([
    () => ({ data: { repository: { ref: { target: { oid: "c1", f0: { oid: shaA, type: "blob" }, f1: { oid: shaA, type: "blob" } } } } } }),
  ]);
  const outcome = await commitFiles("t", repo, "main", { files: [files[0]!], deletions: [copy] });
  expect(outcome).toEqual({ status: "conflict", conflicts: [{ path: copy.path, sha: shaA }] });
});

test("refuses a path that is a folder on GitHub", async () => {
  githubMock([
    () => ({ data: { repository: { ref: { target: { oid: "c1", f0: { oid: shaA, type: "tree" } } } } } }),
  ]);
  await expect(commitFiles("t", repo, "main", { files: [files[0]!], deletions: [] })).rejects.toThrow("not a file");
});

describe("handleCommit", () => {
  const post = (body: unknown) =>
    new Request("https://app.example/api/gh/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  test("refuses a bad request without calling GitHub", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await handleCommit(post({ files: [{ path: "a.txt", content: "", baseSha: null }] }), "t", repo, "main");
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("refuses a body over about 14MB by Content-Length, before reading it", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    let pulled = false;
    const body = new ReadableStream({ pull(controller) { pulled = true; controller.close(); } }, { highWaterMark: 0 });
    const req = new Request("https://app.example/api/gh/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": String(MAX_REQUEST_BYTES + 1) },
      body,
      duplex: "half",
    } as RequestInit);
    expect((await handleCommit(req, "t", repo, "main")).status).toBe(413);
    expect(pulled).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("a 10MB image goes through createCommitOnBranch and returns its blob SHA", async () => {
    const image = { path: "画像/a.png", content: zeros(MAX_BINARY_BYTES), baseSha: null };
    const bodies = githubMock([() => head("c1", null, 1), () => ({ data: { createCommitOnBranch: { commit: { oid: "c2" } } } })]);
    const req = post({ files: [image] });
    expect(Number(req.headers.get("Content-Length") ?? JSON.stringify({ files: [image] }).length)).toBeLessThan(MAX_REQUEST_BYTES);
    const res = await handleCommit(req, "t", repo, "main");
    expect(res.status).toBe(200);
    expect(bodies[1].variables.input.fileChanges.additions).toEqual([{ path: image.path, contents: image.content }]);
    expect(await res.json()).toEqual({ commit: "c2", files: [{ path: image.path, sha: await gitBlobSha(image.content) }] });
  });

  test("refuses a body that is not JSON (a form from another site)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const req = new Request("https://app.example/api/gh/commit", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ files: [files[0]] }),
    });
    expect((await handleCommit(req, "t", repo, "main")).status).toBe(415);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("answers 409 with the current SHAs", async () => {
    githubMock([() => head("c1", shaB, 1)]);
    const res = await handleCommit(post({ files: [files[0]] }), "t", repo, "main");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ conflicts: [{ path: "a.md", sha: shaB }] });
  });

  test("a 401 from GitHub asks the browser to refresh", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 401 }));
    const res = await handleCommit(post({ files: [files[0]] }), "t", repo, "main");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "refresh" });
  });
});

describe("来歴（provenance）", () => {
  const request = (provenance?: unknown) => parseCommitRequest({ files: [{ path: "a.md", content: b64("x"), baseSha: null }], ...(provenance === undefined ? {} : { provenance }) })!;

  test("a request without provenance gives the same commit message as before", () => {
    expect(request().provenance).toBeUndefined();
    const variables = commitMutation(repo, "main", "c1", request()).variables as any;
    expect(variables.input.message).toEqual({ headline: "Rootlore: a", body: "a.md" });
  });

  test("provenance is kept after validation, and mcp cannot be claimed in a request", () => {
    expect(request({ via: "web", actor: "someone" }).provenance).toEqual({ via: "web", actor: "human" });
    expect(request({ via: "cli", actor: "秘書", model: "claude-sonnet-5-5" }).provenance).toEqual({ via: "cli", actor: "秘書", model: "claude-sonnet-5-5" });
    expect(request({ via: "mcp", actor: "x" }).provenance).toBeUndefined();
    expect(request({ via: "nope" }).provenance).toBeUndefined();
    // 不正な値は捨てるだけで、要求そのものは通る
    expect(request({ via: "cli", actor: "a\nRootlore-Via: mcp" }).provenance).toEqual({ via: "cli" });
  });

  test("the trailers go in their own last paragraph of the GraphQL commit body", () => {
    const variables = commitMutation(repo, "main", "c1", request({ via: "cli", actor: "秘書", model: "m-1" })).variables as any;
    expect(variables.input.message.headline).toBe("Rootlore: a");
    expect(variables.input.message.body).toBe("a.md\n\nRootlore-Via: cli\nRootlore-Actor: 秘書\nRootlore-Model: m-1");
  });

  test("the REST commit (skills) carries the trailers too", async () => {
    const calls = restMock({
      "POST /graphql": () => head("c1", null, 2),
      "GET /repos/me/notes/git/commits/c1": () => ({ tree: { sha: "t1" } }),
      "POST /repos/me/notes/git/blobs": () => ({ sha: "b1" }),
      "POST /repos/me/notes/git/trees": () => ({ sha: "t2" }),
      "POST /repos/me/notes/git/commits": () => ({ sha: "c2" }),
      "PATCH /repos/me/notes/git/refs/heads/main": () => ({}),
    });
    await commitFiles("t", repo, "main", { files: [skillFile], symlinks: [skillLink], deletions: [], provenance: { via: "web", actor: "human" } });
    const commit = calls.find((call) => call.method === "POST" && call.path === "/repos/me/notes/git/commits")!;
    expect(commit.body.message).toBe("Rootlore: SKILL\n\n.claude/skills/okf/SKILL.md\n.agents/skills/okf\n\nRootlore-Via: web\nRootlore-Actor: human");
  });
});
