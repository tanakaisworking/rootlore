import type { DataStoreMQ } from "./data/mq.datastore.ts";
import { describe, expect, test, vi } from "vitest";
import type { Client } from "./client.ts";
import { ClientSystem } from "./client_system.ts";
import type { DataStore } from "./data/datastore.ts";
import { WidgetCache } from "./widget_cache.ts";

vi.mock("./components/widget_sandbox_iframe.ts", () => ({}));
vi.mock("./navigator/navigator.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./navigator/navigator.ts")>()),
  restoreDocks: async () => {},
}));

describe("ClientSystem.reloadState (system.reboot)", () => {
  test("rebuilt widgets don't reuse results from the previous Lua environment", async () => {
    const widgetCache = new WidgetCache({} as DataStore);
    // The Lua environment that rendered the page before the reboot.
    let environment = "old";
    const renderWidget = () =>
      widgetCache.prewarmResult("lua:board.tasks():Tasks", async () => ({
        environment,
      }));
    expect(await renderWidget()).toEqual({ environment: "old" });

    let rebuiltWith: unknown;
    const client = {
      widgetCache,
      loadCustomStyles: async () => {},
      // Rebuilding the editor state constructs fresh widgets, which prewarm.
      rebuildEditorState: () => {
        rebuiltWith = renderWidget();
      },
    } as unknown as Client;
    const clientSystem = {
      client,
      loadLuaScripts: async () => {
        environment = "new";
      },
    } as unknown as ClientSystem;

    await ClientSystem.prototype.reloadState.call(clientSystem);

    expect(await rebuiltWith).toEqual({ environment: "new" });
  });
});

describe("ClientSystem.commandsUpdated", () => {
  test("does not crash when commands update before the editor view exists", async () => {
    const client = {
      config: { get: (_key: string, fallback: unknown) => fallback },
      bootConfig: { disableServiceWorker: false, revisions: "disabled" },
      ui: undefined,
      editorView: undefined,
    } as unknown as Client;
    const mq = { requeueTimeouts: vi.fn(async () => []) } as unknown as DataStoreMQ;
    const ds = { kv: {} } as unknown as DataStore;
    const eventHook = {
      apply: vi.fn(),
      addLocalListener: vi.fn(),
    };
    const clientSystem = new ClientSystem(
      client,
      mq,
      ds,
      eventHook as never,
      {} as never,
      false,
    );

    await expect(
      clientSystem.commandHook.emit("commandsUpdated", new Map()),
    ).resolves.toBeUndefined();
  });
});
