/** A finished failure in Attention can be dismissed; an item that still needs an action cannot. */
export function canDismissAttention(item: { bucket: string; phase: string }): boolean {
  return item.bucket === "ATTENTION" && (item.phase === "FAILED" || item.phase === "CANCELLED" || item.phase === "COMPLETED");
}
