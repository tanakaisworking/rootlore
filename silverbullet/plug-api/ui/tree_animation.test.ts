import { describe, expect, it } from "vitest";
import {
  consumeUserToggle,
  heightFrames,
  markUserToggle,
  maxAnimatedPx,
} from "./tree_animation.ts";

describe("user toggle marks", () => {
  it("are consumed once", () => {
    markUserToggle("a", 1000);
    expect(consumeUserToggle("a", 1100)).toBe(true);
    expect(consumeUserToggle("a", 1100)).toBe(false);
  });
  it("expire", () => {
    markUserToggle("b", 1000);
    expect(consumeUserToggle("b", 2000)).toBe(false);
  });
  it("are per folder", () => {
    markUserToggle("c", 1000);
    expect(consumeUserToggle("d", 1000)).toBe(false);
  });
});

describe("heightFrames", () => {
  it("opens from zero and closes to zero", () => {
    expect(heightFrames("open", 100)).toEqual([
      { height: "0px", opacity: 0 },
      { height: "100px", opacity: 1 },
    ]);
    expect(heightFrames("close", 100)[1]).toEqual({ height: "0px", opacity: 0 });
  });
  it("caps very tall lists at one screenful", () => {
    expect(heightFrames("open", 1e6)[1].height).toBe(`${maxAnimatedPx()}px`);
    expect(maxAnimatedPx()).toBeGreaterThan(0);
  });
});
