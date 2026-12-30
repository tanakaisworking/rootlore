/**
 * Folder open/close animation for TreeView.
 *
 * Only a toggle the user just asked for animates. `toggleExpanded` and
 * `expandPath` in navigator/ui/tree_commands.ts mark it (click, keyboard, drag
 * spring-load), after the filtering check, so a toggle that does nothing
 * marks nothing. Expand/collapse all, restoring the saved state and opening
 * folders to reveal the current page change `expanded` without a mark, so
 * they stay instant.
 */

/** Keep equal to the arrow's transition in components.scss. */
export const TOGGLE_ANIMATION_MS = 180;
/** Tallest height that is animated: one screenful. Rows beyond it are off
 * screen, so a taller list (a folder with thousands of notes) clips there
 * and the part nobody sees costs nothing. */
export function maxAnimatedPx(): number {
  return typeof innerHeight === "number" && innerHeight > 0 ? innerHeight : 800;
}
/** A mark older than this belongs to a toggle that did not change the tree. */
const MARK_TTL_MS = 500;

const marks = new Map<string, number>();

/** Called where the user toggles a folder, just before the toggle. */
export function markUserToggle(path: string, now = Date.now()): void {
  if (marks.size > 50) marks.clear();
  marks.set(path, now);
}

/** True once for a folder the user just toggled. */
export function consumeUserToggle(path: string, now = Date.now()): boolean {
  const at = marks.get(path);
  marks.delete(path);
  return at !== undefined && now - at <= MARK_TTL_MS;
}

export function prefersReducedMotion(): boolean {
  return (
    typeof matchMedia === "function" &&
    matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** The height keyframes for opening or closing a group of `fullHeight`. */
export function heightFrames(
  mode: "open" | "close",
  fullHeight: number,
): Keyframe[] {
  const shown = `${Math.min(fullHeight, maxAnimatedPx())}px`;
  const frames = [
    { height: "0px", opacity: 0 },
    { height: shown, opacity: 1 },
  ];
  return mode === "open" ? frames : frames.reverse();
}
