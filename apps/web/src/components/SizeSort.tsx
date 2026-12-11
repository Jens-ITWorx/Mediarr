import { useState } from "react";
import { SelectInput } from "./ui/index.js";
import type { SizeOrder } from "../lib/size-sort.js";
import { t } from "../i18n/messages.js";

export function useSizeSort(key: string): [SizeOrder, (order: SizeOrder) => void] {
  const [order, setOrder] = useState<SizeOrder>(() => {
    try {
      const value = localStorage.getItem(key);
      return value === "asc" || value === "desc" ? value : "default";
    } catch {
      return "default";
    }
  });
  return [
    order,
    (value) => {
      setOrder(value);
      try {
        localStorage.setItem(key, value);
      } catch {
        /* Retain this visit's choice. */
      }
    },
  ];
}

export function SizeSort({
  value,
  onChange,
  label = t("ux.label.sort"),
  defaultLabel = t("residual.default_order_f44484"),
}: {
  value: SizeOrder;
  onChange: (order: SizeOrder) => void;
  label?: string;
  defaultLabel?: string;
}) {
  return (
    <label className="flex min-w-0 items-center gap-1.5 text-meta text-ink-3">
      <span className="hidden uppercase tracking-label lg:inline">{label}</span>
      <SelectInput
        aria-label={label}
        className="w-auto max-w-full"
        value={value}
        onChange={(event) => onChange(event.target.value as SizeOrder)}
      >
        <option value="default">{defaultLabel}</option>
        <option value="desc">{t("sizeSort.sizeLargestFirst")}</option>
        <option value="asc">{t("sizeSort.sizeSmallestFirst")}</option>
      </SelectInput>
    </label>
  );
}
