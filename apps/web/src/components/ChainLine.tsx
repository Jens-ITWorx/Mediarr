import { useAmbientElement } from "../lib/ambient.js";
import { CHAIN_HEIGHTS, chainSegments } from "../lib/chain-figure.js";
import type { CSSProperties } from "react";

/** A point of light that travels from one station to the next while that station works. */
function TravellingLight({ index }: { index: number }) {
  const ref = useAmbientElement();
  const from = CHAIN_HEIGHTS[index]!;
  const style = { "--i": index, "--from": from, "--rise": CHAIN_HEIGHTS[index + 1]! - from } as CSSProperties;
  return <span ref={ref} aria-hidden="true" className="travelling-light" style={style} />;
}

/** The line of the chain figure. `lit` are the stations at work, `walked` those a title has passed. */
export function ChainLine({ lit = [], walked = 0 }: { lit?: readonly boolean[]; walked?: number }) {
  return (
    <div aria-hidden="true" className="chain-line">
      <svg viewBox="0 0 4 1" preserveAspectRatio="none" focusable="false">
        {chainSegments().map((segment, index) => (
          <line key={index} {...segment} data-lit={lit[index] || undefined} data-walked={index < walked || undefined} />
        ))}
      </svg>
      {chainSegments().map((_, index) => (lit[index] ? <TravellingLight key={index} index={index} /> : null))}
    </div>
  );
}
