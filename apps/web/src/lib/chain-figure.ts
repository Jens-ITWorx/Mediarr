/**
 * The shape of the chain: five corners that draw an M. 0 is the top of the figure, 1 the foot.
 * The mark, the chain above the work pages and the path on a title page all share it; styles.css
 * repeats the heights as `--y` per station.
 */
export const CHAIN_HEIGHTS = [1, 0, 0.5, 0, 1] as const;

export interface ChainSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** The four lines between the corners in a 4 × 1 box; line n leaves station n. */
export function chainSegments(): ChainSegment[] {
  return CHAIN_HEIGHTS.slice(0, -1).map((y1, index) => ({ x1: index, y1, x2: index + 1, y2: CHAIN_HEIGHTS[index + 1]! }));
}
