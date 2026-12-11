import { useLayoutEffect, useState } from "react";
/** Local opt-in: first activation mounts, subsequent hidden tabs retain their original draft/action state. */
export function useVisitedWorkspaces(active: string) {
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set([active]));
  useLayoutEffect(() => { setVisited(previous => previous.has(active) ? previous : new Set([...previous, active])); }, [active]);
  return (id: string) => id === active || visited.has(id);
}
