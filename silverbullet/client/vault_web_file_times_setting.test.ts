import { describe, expect, it } from "vitest";
import { readFileTimesSetting } from "./vault_web_file_times_setting.ts";

describe("readFileTimesSetting", () => {
  it("is on unless turned off", () => {
    expect(readFileTimesSetting(undefined)).toBe(true);
    expect(readFileTimesSetting({ getItem: () => null })).toBe(true);
    expect(readFileTimesSetting({ getItem: () => "off" })).toBe(false);
    expect(readFileTimesSetting({ getItem: () => { throw new Error("blocked"); } })).toBe(true);
  });
});

