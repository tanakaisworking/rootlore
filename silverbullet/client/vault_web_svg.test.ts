// vault-web: SVG の添付は <img> でだけ出し、同じオリジンの文書としてスクリプトを動かさない（vault_web_svg.ts）
import type { DocumentMeta, FileMeta } from "@silverbulletmd/silverbullet/type/index";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Client } from "./client.ts";
import { resolveDocumentEditor } from "./document_editor_resolver.ts";
import { createMediaElement, mediaKindFor } from "./media.ts";
import { MediaDocumentViewer } from "./media_document_viewer.ts";
import { buildLocalFileResponse } from "./service_worker/byte_range.ts";
import { MediaTestElement, mediaTestDocument } from "./test_media_dom.ts";
import { isSvgContentType } from "./vault_web_svg.ts";

let doc: ReturnType<typeof mediaTestDocument>;
beforeEach(() => {
  doc = mediaTestDocument();
  vi.stubGlobal("document", doc);
});
afterEach(() => vi.unstubAllGlobals());

const svgMeta: DocumentMeta = {
  name: "Attachments/diagram.svg",
  extension: "svg",
  contentType: "image/svg+xml",
  lastModified: "2026-12-12T00:00:00Z",
  created: "",
  size: 300,
  perm: "rw",
  ref: "Attachments/diagram.svg",
  tag: "document",
};

test("SVG の種類を見分ける", () => {
  expect(isSvgContentType("image/svg+xml")).toBe(true);
  expect(isSvgContentType(" IMAGE/SVG+XML; charset=utf-8")).toBe(true);
  expect(isSvgContentType("image/png")).toBe(false);
  expect(isSvgContentType(undefined)).toBe(false);
});

test("SVG を開くと、本文ではなく画像（<img>）として出す", () => {
  const capabilityHook = vi.fn(() => true);
  expect(resolveDocumentEditor(svgMeta, new Map(), { supports: capabilityHook })).toEqual(
    expect.objectContaining({ kind: "media", mediaType: "image", needsBytes: false }),
  );
  expect(mediaKindFor("image/svg+xml", { supports: () => false })).toBe("image");
});

test("ノートに埋め込んだ SVG も <img> になる", () => {
  const element = createMediaElement({ url: "/.fs/a.svg", contentType: "image/svg+xml", title: "a.svg" });
  expect(element?.tagName).toBe("IMG");
});

test("SVG のビューアは <img> だけを置き、<object>・<iframe>・<embed> を使わない", () => {
  const cm = new MediaTestElement("div");
  doc.parent.appendChild(cm);
  const viewer = new MediaDocumentViewer(
    doc.parent as unknown as HTMLElement,
    { openUrl: vi.fn() } as unknown as Client,
    { supports: () => true },
  );
  viewer.openFile(undefined, svgMeta, undefined);
  expect(doc.parent.find("img")).toBeDefined();
  for (const tag of ["object", "iframe", "embed"]) {
    expect(doc.parent.find(tag)).toBeUndefined();
  }
});

test("SVG のファイルそのものは、ダウンロード扱いで、開かれてもスクリプトを動かさない", () => {
  const meta: FileMeta = { name: "a.svg", size: 5, contentType: "image/svg+xml", created: 0, lastModified: 0, perm: "rw" };
  const response = buildLocalFileResponse(meta, new TextEncoder().encode("<svg/>"), new Request("http://local/.fs/a.svg"));
  expect(response.headers.get("Content-Disposition")).toBe("attachment");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  const csp = response.headers.get("Content-Security-Policy") ?? "";
  expect(csp).toMatch(/(^|; )sandbox(;|$)/);
  expect(csp).toContain("default-src 'none'");
  expect(csp).not.toContain("script-src");
});
