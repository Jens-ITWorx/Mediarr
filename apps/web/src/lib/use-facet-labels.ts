import { useCallback, useState } from "react";
import type { VideoFacetFamily } from "./video-library-filters.js";

/**
 * AU perf: the active-filter chips name a chosen root folder or version setup by its server label.
 * The list no longer carries the facets, so the filter panel reports each label once its family has
 * loaded. Labels belong to one actor scope: a scope change starts from nothing, and an unknown value
 * shows as itself.
 */
export function useFacetLabels(scopeKey: string): [(family: VideoFacetFamily, value: string) => string, (family: VideoFacetFamily, value: string, label: string) => void] {
  const [state, setState] = useState<{ scope: string; labels: Record<string, string> }>(() => ({ scope: scopeKey, labels: {} }));
  const remember = useCallback((family: VideoFacetFamily, value: string, label: string) => setState(previous => {
    const key = `${family}\u0000${value}`, labels = previous.scope === scopeKey ? previous.labels : {};
    if (previous.scope === scopeKey && labels[key] === label) return previous;
    return { scope: scopeKey, labels: { ...labels, [key]: label } };
  }), [scopeKey]);
  const label = (family: VideoFacetFamily, value: string) => (state.scope === scopeKey ? state.labels[`${family}\u0000${value}`] : undefined) ?? value;
  return [label, remember];
}
