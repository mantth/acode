/**
 * Distance (px) from the bottom of the transcript that still counts as "pinned
 * to the live stream". Beyond it the viewport is treated as user-owned and the
 * auto-follow stops.
 */
export const NEAR_BOTTOM_THRESHOLD_PX = 96;

/** Whether the viewport is close enough to the bottom to keep following the stream. */
export function isNearBottom(
  metrics: { scrollHeight: number; scrollTop: number; clientHeight: number },
  threshold = NEAR_BOTTOM_THRESHOLD_PX,
): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= threshold;
}

/**
 * Whether a user gesture is scrolling the transcript away from the bottom.
 *
 * This is evaluated from the input event itself, before any layout/paint runs, so
 * the auto-follow can be detached immediately. Relying on the `scroll` event
 * alone loses the race: while the agent streams reasoning/text the content keeps
 * growing, and the follow effect can re-pin the viewport in the same frame the
 * user swipes up.
 */
export function isScrollAwayIntent(
  gesture: { deltaY?: number; key?: string },
  metrics: { scrollHeight: number; scrollTop: number; clientHeight: number },
): boolean {
  if (isNearBottom(metrics)) return false;
  if (typeof gesture.deltaY === "number") return gesture.deltaY < 0;
  if (typeof gesture.key === "string") {
    return ["ArrowUp", "PageUp", "Home"].includes(gesture.key);
  }
  // Touch gesture without a directional value: treat it as an attempt to move.
  return true;
}
