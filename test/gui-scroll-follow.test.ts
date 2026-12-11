import { describe, expect, it } from "vitest";
import { isNearBottom, isScrollAwayIntent } from "../ui/gui/src/utils/scroll-follow.js";

const tall = { scrollHeight: 2000, scrollTop: 0, clientHeight: 600 };
const pinned = { scrollHeight: 2000, scrollTop: 1400, clientHeight: 600 };

describe("transcript auto-follow", () => {
  it("treats the viewport as pinned only within the near-bottom threshold", () => {
    expect(isNearBottom(pinned)).toBe(true);
    expect(isNearBottom({ scrollHeight: 2000, scrollTop: 1000, clientHeight: 600 })).toBe(false);
    expect(isNearBottom({ scrollHeight: 100, scrollTop: 0, clientHeight: 100 })).toBe(true);
  });

  it("detects an upward wheel gesture while the user has scrolled away", () => {
    expect(isScrollAwayIntent({ deltaY: -120 }, tall)).toBe(true);
    expect(isScrollAwayIntent({ deltaY: 120 }, tall)).toBe(false);
  });

  it("ignores gestures that happen while still pinned to the bottom", () => {
    // Pinned: the stream should keep following, even if a stray wheel-up arrives.
    expect(isScrollAwayIntent({ deltaY: -120 }, pinned)).toBe(false);
    expect(isScrollAwayIntent({ key: "ArrowUp" }, pinned)).toBe(false);
  });

  it("treats keyboard navigation away from the bottom as a detach", () => {
    expect(isScrollAwayIntent({ key: "PageUp" }, tall)).toBe(true);
    expect(isScrollAwayIntent({ key: "Home" }, tall)).toBe(true);
    expect(isScrollAwayIntent({ key: "ArrowDown" }, tall)).toBe(false);
  });

  it("treats a directionless touch move away from the bottom as a detach", () => {
    expect(isScrollAwayIntent({}, tall)).toBe(true);
  });
});
