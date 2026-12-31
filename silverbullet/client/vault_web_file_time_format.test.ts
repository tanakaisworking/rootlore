import { describe, expect, it } from "vitest";
import { readFileTimeFormat, saveFileTimeFormat, fileTimeFormat, fileTimeFormatEvent } from "./vault_web_file_times_setting.ts";

describe("readFileTimeFormat", () => {
  it("defaults to compact and falls back on bad values", () => {
    expect(readFileTimeFormat(undefined)).toBe("short");
    expect(readFileTimeFormat({ getItem: () => null })).toBe("short");
    expect(readFileTimeFormat({ getItem: () => "weird" })).toBe("short");
    expect(readFileTimeFormat({ getItem: () => "short" })).toBe("short");
    expect(readFileTimeFormat({ getItem: () => "locale" })).toBe("locale");
    expect(readFileTimeFormat({ getItem: () => { throw new Error("blocked"); } })).toBe("short");
  });

  it("saves, announces the change and restores the default", () => {
    const data = new Map<string, string>();
    const store = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    };
    const events: unknown[] = [];
    const target = new EventTarget();
    Object.assign(globalThis, { localStorage: store });
    const original = globalThis.dispatchEvent;
    globalThis.dispatchEvent = (e: Event) => (events.push((e as CustomEvent).detail), target.dispatchEvent(e));
    try {
      saveFileTimeFormat("locale");
      expect(fileTimeFormat()).toBe("locale");
      saveFileTimeFormat("short");
      expect(fileTimeFormat()).toBe("short");
      expect(data.size).toBe(0);
      expect(events).toEqual(["locale", "short"]);
      expect(fileTimeFormatEvent).toBe("vw-file-time-format");
    } finally {
      globalThis.dispatchEvent = original;
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });
});
