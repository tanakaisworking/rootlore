// ノート本文の裸の URL と、URL や Vault 内のパスだけが書かれた `インラインコード` を、
// 読んでいる画面でリンクにする。どこへのリンクかの判定は
// markdown_renderer/vault_web_link_target.ts にあり、表や埋め込みの HTML も同じ判定を使う。
import { syntaxTree } from "@codemirror/language";
import type { Range } from "@codemirror/state";
import { Decoration } from "@codemirror/view";
import {
  encodePageURI,
  encodeRef,
  type Path,
} from "@silverbulletmd/silverbullet/lib/ref";
import type { PathIndex } from "@silverbulletmd/silverbullet/lib/resolve_path";
import type { Client } from "../client.ts";
import {
  followablePath,
  inlineCodeLinkTarget,
  notePathAttribute,
  webUrlTarget,
} from "../markdown_renderer/vault_web_link_target.ts";
import { decoratorStateField, isCursorInRange } from "./util.ts";

// Marks the anchors this file renders, so a click handler knows it may act on
// them without the plug round trip.
const noteLinkAttribute = "data-sb-note-link";

function webLink(url: string) {
  return Decoration.mark({
    tagName: "a",
    class: "sb-link sb-note-link",
    attributes: { href: url, [noteLinkAttribute]: "url" },
  });
}

function pathLink(path: Path) {
  return Decoration.mark({
    tagName: "a",
    class: "sb-link sb-note-link",
    attributes: {
      href: encodePageURI(encodeRef({ path })),
      [noteLinkAttribute]: "path",
      [notePathAttribute]: path,
    },
  });
}

const insideOtherLink = new Set(["Link", "Image"]);

export function noteLinkPlugin(files: () => PathIndex) {
  return decoratorStateField((state) => {
    const marks: Range<Decoration>[] = [];
    syntaxTree(state).iterate({
      enter: (ref) => {
        if (ref.name !== "NakedURL" && ref.name !== "InlineCode") {
          return;
        }
        // Text inside [title](url) already belongs to that link.
        if (ref.node.parent && insideOtherLink.has(ref.node.parent.name)) {
          return false;
        }
        // While the cursor is inside, leave the raw text to edit.
        if (isCursorInRange(state, [ref.from, ref.to])) {
          return false;
        }
        if (ref.name === "NakedURL") {
          const url = webUrlTarget(state.sliceDoc(ref.from, ref.to));
          if (url) {
            marks.push(webLink(url).range(ref.from, ref.to));
          }
          return false;
        }
        const open = ref.node.firstChild;
        const close = ref.node.lastChild;
        if (
          open?.name !== "CodeMark" ||
          close?.name !== "CodeMark" ||
          open.to >= close.from
        ) {
          return false;
        }
        const target = inlineCodeLinkTarget(
          state.sliceDoc(open.to, close.from),
          files(),
        );
        if (target) {
          const mark =
            target.kind === "url" ? webLink(target.url) : pathLink(target.path);
          marks.push(mark.range(open.to, close.from));
        }
        return false;
      },
    });
    return Decoration.set(marks, true);
  });
}

/**
 * Follows a link rendered by {@link noteLinkPlugin} or a markdown link to an
 * external page, inside the click or tap that activated it. Opening the page
 * here, not after the plug round trip, keeps mobile browsers from treating
 * the new tab as an unrequested popup. Returns false for anything else, which
 * keeps its existing route.
 */
export function followNoteLink(
  client: Pick<Client, "openUrl" | "navigate" | "clientSystem">,
  target: EventTarget | null,
  newWindow: boolean,
): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  const anchor = target.closest("a");
  if (!anchor) {
    return false;
  }
  if (anchor.getAttribute(noteLinkAttribute) === "path") {
    const path = followablePath(
      anchor.getAttribute(notePathAttribute),
      client.clientSystem.allKnownFiles,
    );
    if (!path) {
      return false;
    }
    void client.navigate({ path }, false, newWindow);
    return true;
  }
  const isEditorLink =
    anchor.hasAttribute(noteLinkAttribute) ||
    anchor.classList.contains("sb-link");
  const url = isEditorLink
    ? webUrlTarget(anchor.getAttribute("href") ?? "")
    : null;
  if (url) {
    client.openUrl(url);
    return true;
  }
  return false;
}
