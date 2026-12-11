/**
 * MA033: a poster card offers the server's TMDB widths and lets the browser pick the one that fits
 * the column and the screen density. Only Mediarr's own poster endpoint understands `w`; any other
 * source keeps its single `src`.
 */
const POSTER_PATH = /^\/api\/v1\/artwork\/poster\/[^/?#]+(?:\?[^#]*)?$/;

/**
 * A card is half the row on a small phone, a third from 400 px (MA054), and about 180-260 px on
 * wider screens.
 */
export const POSTER_CARD_SIZES = "(max-width: 399px) 50vw, (max-width: 639px) 34vw, 220px";

function withWidth(src: string, width: number): string {
  return `${src}${src.includes("?") ? "&" : "?"}w=${width}`;
}

/** `srcset` for a poster card, or undefined when the source cannot be resized. */
export function posterSrcSet(src: string | null | undefined): string | undefined {
  if (!src || !POSTER_PATH.test(src)) return undefined;
  // The plain URL is the 500 px display size the server already serves.
  return `${withWidth(src, 185)} 185w, ${withWidth(src, 342)} 342w, ${src} 500w`;
}


/** MA022: with the data saver on, a poster comes in its smallest width only. */
export function leanPosterSrc(src: string | null | undefined): string | null {
  if (!src) return null;
  return POSTER_PATH.test(src) ? withWidth(src, 185) : src;
}