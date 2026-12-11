import { useEffect, useRef } from "react";
import { isCurrentMixedReadScope } from "../auth.js";
import { libraryListParams } from "../lib/video-library-filters.js";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { downloadCsv } from "../lib/csv.js";
import { fetchInventory, inventoryCsv, inventoryFileName, type InventoryRow } from "../lib/library-inventory.js";
import type { ListSearch } from "../lib/library-list.js";
import { Button } from "./ui/index.js";

/** FE042: download the library list, under its current search and filter, as a CSV inventory. */
export function InventoryExport({
  kind,
  path,
  listKey,
  search,
  scope,
  role,
}: {
  kind: "movie" | "series";
  path: string;
  listKey: string;
  search: ListSearch;
  scope: readonly [string, boolean];
  role: string;
}) {
  const qc = useQueryClient();
  const context = JSON.stringify([...scope, role, libraryListParams(search).toString()]);
  const latest = useRef(context); latest.current = context;
  const alive = useRef(true), controllers = useRef(new Set<AbortController>());
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; for (const controller of controllers.current) controller.abort(); controllers.current.clear(); };
  }, [context]);
  const run = useMutation({
    mutationFn: async () => {
      const controller = new AbortController(), started = context;
      const assertCurrent = () => {
        controller.signal.throwIfAborted();
        if (!alive.current || latest.current !== started || !isCurrentMixedReadScope(qc, scope) || qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role !== role) throw new Error(t("videoLibrary.scopeChanged"));
      };
      controllers.current.add(controller);
      try {
        assertCurrent();
        const rows = await fetchInventory<InventoryRow>(path, listKey, search, { signal: controller.signal, assertCurrent, publicOnly: !scope[1] });
        assertCurrent();
        downloadCsv(inventoryFileName(kind), inventoryCsv(kind, rows));
        return rows.length;
      } finally { controllers.current.delete(controller); }
    },
  });
  return (
    <span className="flex flex-wrap items-center justify-end gap-2">
      {run.isSuccess && (
        <span role="status" className="text-meta text-ink-3">
          {t("inventory.done", { count: run.data })}
        </span>
      )}
      {run.isError && (
        <span role="alert" className="text-meta text-danger">
          {(run.error as Error).message}
        </span>
      )}
      <Button variant="ghost" disabled={run.isPending} onClick={() => run.mutate()}>
        {run.isPending ? t("inventory.busy") : t("inventory.button")}
      </Button>
    </span>
  );
}
