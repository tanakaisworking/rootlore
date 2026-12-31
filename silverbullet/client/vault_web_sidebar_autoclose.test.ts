import { expect, test } from "vitest";
import { shouldCloseSidebarOnPageChange } from "./vault_web_sidebar_autoclose.ts";

const base = { previousPath: "a.md", currentPath: "b.md", narrowScreen: true, sidebarOpen: true };

test("closes when the page changes while the drawer overlaps the main area", () => {
  expect(shouldCloseSidebarOnPageChange(base)).toBe(true);
});

test("does not close on wide screens where the sidebar sits beside the page", () => {
  expect(shouldCloseSidebarOnPageChange({ ...base, narrowScreen: false })).toBe(false);
});

test("does not close when the page is unchanged (folder or section toggles)", () => {
  expect(shouldCloseSidebarOnPageChange({ ...base, currentPath: "a.md" })).toBe(false);
});

test("does not close when the sidebar is already closed", () => {
  expect(shouldCloseSidebarOnPageChange({ ...base, sidebarOpen: false })).toBe(false);
});

test("does not close on the first page shown at startup", () => {
  expect(shouldCloseSidebarOnPageChange({ ...base, previousPath: undefined })).toBe(false);
});
