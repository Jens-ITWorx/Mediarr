import { useId, useState } from "react";
import { t } from "../i18n/messages.js";
import { formatNumber } from "../lib/format.js";
import { filterRestrictionTags, selectedRestrictionTag, type RestrictionTagOptions } from "../lib/restriction-tag-options.js";
import { SelectInput, TextInput } from "./ui/index.js";
import { Tooltip } from "./ui/Tooltip.js";

/** Search the bounded catalog, never title lists. Selection changes only the existing rule draft. */
export function ReleaseRestrictionTagPicker({ snapshot, scopeId, disabled, onChange }: {
  snapshot: RestrictionTagOptions | undefined; scopeId: string; disabled: boolean; onChange: (id: string) => void;
}) {
  const id = useId();
  const [search, setSearch] = useState("");
  const selected = selectedRestrictionTag(snapshot?.tags, scopeId);
  const matches = filterRestrictionTags(snapshot?.tags ?? [], search);
  const options = matches.slice(0, 100);
  if (selected && !options.some(tag => tag.id === selected.id)) options.unshift(selected);
  const name = (tag: NonNullable<typeof selected>) => t("restrictionTags.option", { name: tag.label, count: tag.titleCount === null ? t("restrictionTags.unknownCount") : t("restrictionTags.count", { count: formatNumber(tag.titleCount) }) });
  return <div className="grid min-w-0 gap-2 text-meta text-ink-2">
    <label htmlFor={`${id}-search`}>{t("restrictionTags.search")}</label>
    <TextInput id={`${id}-search`} type="search" value={search} disabled={disabled} onChange={event => setSearch(event.target.value)} />
    <label htmlFor={`${id}-select`}>{t("restrictionTags.choose")}</label>
    <SelectInput id={`${id}-select`} value={selected ? scopeId : ""} disabled={disabled || !snapshot} onChange={event => onChange(event.target.value)}>
      <option value="">{t("restrictionTags.placeholder")}</option>
      {options.map(tag => <option key={tag.id} value={String(tag.id)}>{name(tag)}</option>)}
    </SelectInput>
    {selected && <Tooltip content={t("restrictionTags.id", { id: selected.id })}><span tabIndex={0} className="break-words rounded-control focus-visible:outline focus-visible:outline-info">{t("restrictionTags.selected", { name: name(selected) })}</span></Tooltip>}
    {scopeId && snapshot && !selected && <Tooltip content={t("restrictionTags.id", { id: scopeId })}><span tabIndex={0} role="alert" className="break-words">{t("restrictionTags.unavailable")}</span></Tooltip>}
    {snapshot?.tags.length === 0 && <p>{t("restrictionTags.empty")}</p>}
    {snapshot && snapshot.tags.length > 0 && matches.length === 0 && <p role="status">{t("restrictionTags.noMatch")}</p>}
    {matches.length > 100 && <p>{t("restrictionTags.refine")}</p>}
    {snapshot?.tagsTruncated && <p role="status">{t("restrictionTags.truncated")}</p>}
    <p className="text-ink-3">{t("restrictionTags.countBasis")}</p>
  </div>;
}
