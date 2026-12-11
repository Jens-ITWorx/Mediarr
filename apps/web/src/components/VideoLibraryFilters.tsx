import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope } from "../auth.js";
import { api } from "../lib/api.js";
import type { ListSearch } from "../lib/library-list-search.js";
import { libraryListParams, readVideoFacetPage, VIDEO_FACET_FAMILIES, type VideoFacetFamily, type VideoFacetPage } from "../lib/video-library-filters.js";
import { t } from "../i18n/messages.js";
import { formatNumber } from "../lib/format.js";
import { Button, SelectInput, TextInput } from "./ui/index.js";
import { onRovingKeyDown } from "../lib/roving-group.js";
import { NaturalLibraryQuery } from "./NaturalLibraryQuery.js";

interface Props {
  path: "/movies" | "/series";
  search: ListSearch;
  scope: readonly [string, boolean];
  role: string;
  busy: boolean;
  /** The list itself failed: its filters describe a view that is not shown, so they are withheld too. */
  unavailable?: boolean;
  onChange: (patch: Partial<ListSearch>) => void;
  /** The server label of a chosen option once its family has loaded, for the active-filter chips. */
  onLabel?: (family: VideoFacetFamily, value: string, label: string) => void;
  /** Families the person opened, kept by the page so a filter change (which remounts this panel) keeps them open. */
  openFamilies?: readonly VideoFacetFamily[];
  onOpenFamilies?: (families: VideoFacetFamily[]) => void;
}
/** `first` is the family's opening page; `pages` hold continuations, or a search's own pages when `replaced`. */
interface OptionsState { open: boolean; first: VideoFacetPage | null; pages: VideoFacetPage[]; search: string; typed: string; pending: boolean; failed: boolean; replaced: boolean; dropped: boolean }
const field: Record<VideoFacetFamily, "genre" | "decade" | "rootFolderId" | "representationProfileId"> = { genre: "genre", decade: "decade", root: "rootFolderId", profile: "representationProfileId" };
const selectedValue = (search: ListSearch, family: VideoFacetFamily) => { const value = search[field[family]]; return value === undefined ? "" : String(value); };
const emptyState = (open: boolean): OptionsState => ({ open, first: null, pages: [], search: "", typed: "", pending: false, failed: false, replaced: false, dropped: false });
const initial = (search: ListSearch, remembered: readonly VideoFacetFamily[]) => Object.fromEntries(VIDEO_FACET_FAMILIES.map(family => [family, emptyState(!!selectedValue(search, family) || remembered.includes(family))])) as Record<VideoFacetFamily, OptionsState>;

/**
 * Existing toolbar controls backed by full-library server facets, never the loaded row window.
 * AU perf: the list no longer waits for the facets. A family reads its options only when it is open,
 * and a family with a chosen value starts open, so its options and label arrive without a click.
 */
export function VideoLibraryFilters({ path, search, scope, role, busy, unavailable = false, onChange, onLabel, openFamilies: remembered = [], onOpenFamilies }: Props) {
  const qc = useQueryClient(), [options, setOptions] = useState(() => initial(search, remembered));
  const controllers = useRef(new Map<VideoFacetFamily, AbortController>()), alive = useRef(true), generation = useRef(0);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  const abortAll = () => { for (const controller of controllers.current.values()) controller.abort(); controllers.current.clear(); };
  const fetchPage = async (family: VideoFacetFamily, offset: number, term: string, signal: AbortSignal) => {
    const params = libraryListParams(search);
    if (!scope[1]) params.set("publicOnly", "1");
    params.set("facetFamily", family); params.set("facetOffset", String(offset)); params.set("facetLimit", "100");
    if (term) params.set("facetSearch", term);
    const body = await api<unknown>(`${path}?${params}`, { signal });
    signal.throwIfAborted();
    return readVideoFacetPage(body, family, offset);
  };
  const load = async (family: VideoFacetFamily, offset: number, term: string): Promise<void> => {
    if (busy || !current() || controllers.current.has(family)) return;
    const controller = new AbortController(), started = generation.current;
    controllers.current.set(family, controller);
    const valid = () => alive.current && generation.current === started && current() && !controller.signal.aborted;
    // An opening read (offset 0, no search term) refills `first`; a search replaces the shown pages.
    const opening = offset === 0 && !term;
    setOptions(previous => ({ ...previous, [family]: { ...previous[family], pending: true, failed: false, ...(opening ? { first: null, pages: [], search: "", replaced: false, dropped: false } : offset === 0 ? { pages: [], search: term, replaced: true, dropped: false } : {}) } }));
    try {
      if (!valid()) return;
      const page = await fetchPage(family, offset, term, controller.signal);
      if (!valid()) return;
      setOptions(previous => {
        const state = previous[family];
        if (opening) return { ...previous, [family]: { ...state, first: page, pages: [], search: "", pending: false, failed: false, replaced: false, dropped: false } };
        const pages = offset === 0 ? [page] : [...state.pages, page];
        const head = state.replaced || offset === 0 ? [] : state.first ? [state.first] : [];
        const values = [...head, ...pages].flatMap(part => part.items).map(item => item.value);
        if (new Set(values).size !== values.length) return { ...previous, [family]: { ...state, pending: false, failed: true } };
        return { ...previous, [family]: { ...state, pages: pages.slice(-5), search: term, pending: false, failed: false, replaced: offset === 0 || state.replaced, dropped: state.dropped || pages.length > 5 } };
      });
    } catch {
      if (valid()) setOptions(previous => ({ ...previous, [family]: { ...previous[family], pending: false, failed: true } }));
    } finally { if (controllers.current.get(family) === controller) controllers.current.delete(family); }
  };
  useEffect(() => { alive.current = true; return () => { alive.current = false; abortAll(); }; }, []);
  // A refresh of the list (busy) makes every loaded option stale: drop them and reread the open families.
  useEffect(() => {
    if (busy) { generation.current += 1; abortAll(); setOptions(previous => Object.fromEntries(VIDEO_FACET_FAMILIES.map(family => [family, { ...emptyState(previous[family].open), typed: previous[family].typed }])) as Record<VideoFacetFamily, OptionsState>); }
  }, [busy]);
  const openFamilies = VIDEO_FACET_FAMILIES.filter(family => options[family].open).join(",");
  useEffect(() => {
    if (busy || unavailable) return;
    for (const family of VIDEO_FACET_FAMILIES) {
      const state = options[family];
      if (state.open && !state.first && !state.pending && !state.failed && !state.replaced) void load(family, 0, "");
    }
    // `load` reads the latest state through setOptions; only an opened family or a settled list starts a read.
  }, [openFamilies, busy, unavailable]);
  // Every open family (opened by hand or by a chosen value) stays open across the remount a filter change causes.
  useEffect(() => { onOpenFamilies?.(openFamilies ? openFamilies.split(",") as VideoFacetFamily[] : []); }, [openFamilies, onOpenFamilies]);
  useEffect(() => {
    if (!onLabel) return;
    for (const family of VIDEO_FACET_FAMILIES) {
      const value = selectedValue(search, family), state = options[family];
      const item = [...(state.first && !state.replaced ? [state.first] : []), ...state.pages].flatMap(page => page.items).find(entry => entry.value === value);
      if (value && item && !state.failed) onLabel(family, value, item.label);
    }
  }, [options, search, onLabel]);
  const genres = async (): Promise<readonly string[]> => {
    const loaded = options.genre.first;
    if (loaded) return loaded.items.map(item => item.value);
    if (busy || !current()) return [];
    const controller = new AbortController();
    try { return (await fetchPage("genre", 0, "", controller.signal)).items.map(item => item.value); } catch { return []; }
  };
  if (!current()) return null;
  // AU-A08/D02: families start closed (an active one opens), and the loading line keeps the closed
  // panel's height so the grid does not jump when the options arrive.
  if (busy || unavailable) return <p className="my-3 min-h-60 text-meta text-ink-2" role="status">{t(busy ? "videoLibrary.loading" : "videoLibrary.optionsUnavailable")}</p>;
  return <section className="video-library-filters my-3 rounded-panel border border-rule bg-raised px-3 py-1" aria-label={t("videoLibrary.filters")}>
    {VIDEO_FACET_FAMILIES.map(family => {
      const state = options[family], first = state.first;
      const pages = state.failed ? [] : state.replaced ? state.pages : first ? [first, ...state.pages] : [];
      const items = pages.flatMap(page => page.items), last = pages.at(-1);
      const value = selectedValue(search, family);
      const pick = (next: string) => onChange({ [field[family]]: next ? family === "decade" ? Number(next) : next : undefined });
      const selectedMissing = value && !items.some(item => item.value === value);
      const searching = state.typed.trim() !== state.search;
      const toggle = (open: boolean) => {
        if (open === state.open) return;
        setOptions(previous => ({ ...previous, [family]: { ...previous[family], open } }));
      };
      return <details key={family} className="min-w-0 border-b border-rule py-1 last:border-0" open={state.open} data-facet-pending={state.pending ? "" : undefined}>
        {/* The open state is ours (it survives remounts and decides what is read), so the summary toggles it. */}
        <summary className="min-h-11 cursor-pointer content-center text-meta font-semibold text-ink-2" id={`video-filter-${family}`} onClick={event => { event.preventDefault(); toggle(!state.open); }}><span className="ml-1">{t(`videoLibrary.${family}`)}</span><span className="ml-3 font-normal text-ink-3">{value ? items.find(item => item.value === value)?.label ?? value : t("videoLibrary.all")}</span>{first && <span className="float-right ml-2 font-normal text-ink-3">{formatNumber(first.total)}</span>}</summary>
        {state.open && <div className="pb-2 pl-3">
        {/* MA097: one Tab stop per chip group (the chosen chip); the arrows move between chips */}
        {family === "genre" || family === "decade" ? <div className="flex flex-wrap gap-1" role="group" aria-labelledby={`video-filter-${family}`} onKeyDown={event => onRovingKeyDown(event)}>
          <Button data-roving="" tabIndex={!value || (state.pending && !selectedMissing) ? 0 : -1} variant="ghost" aria-pressed={!value} onClick={() => pick("")}>{t("videoLibrary.all")}</Button>
          {selectedMissing && !state.pending && <Button data-roving="" tabIndex={0} className="h-auto max-w-full whitespace-normal break-words text-left" variant="secondary" aria-pressed onClick={() => pick("")}>{t("videoLibrary.savedSelection", { value: JSON.stringify(value) })}</Button>}
          {items.map(item => <Button key={item.value} data-roving="" tabIndex={value === item.value && !state.pending ? 0 : -1} className="h-auto max-w-full whitespace-normal break-words text-left" variant={value === item.value ? "secondary" : "ghost"} aria-pressed={value === item.value} disabled={state.pending} onClick={() => pick(value === item.value ? "" : item.value)}>{family === "decade" ? `${item.value}–${Number(item.value) + 9}` : item.label} ({formatNumber(item.count)})</Button>)}
        </div> : <SelectInput className="w-full max-w-xl" aria-labelledby={`video-filter-${family}`} value={value} disabled={state.pending} onChange={event => pick(event.target.value)}>
          <option value="">{t("videoLibrary.all")}</option>
          {selectedMissing && <option value={value}>{t("videoLibrary.savedSelection", { value: JSON.stringify(value) })}</option>}
          {items.map(item => <option key={item.value} value={item.value}>{item.label} ({formatNumber(item.count)})</option>)}
        </SelectInput>}
        {((first && first.nextOffset !== null) || state.search || state.typed) && <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); void load(family, 0, state.typed.trim()); }}>
          <label className="min-w-0 flex-1 text-meta text-ink-2">{t("videoLibrary.findOptions", { family: t(`videoLibrary.${family}`) })}<TextInput className="mt-1 w-full" type="search" maxLength={120} value={state.typed} disabled={state.pending} onChange={event => setOptions(previous => ({ ...previous, [family]: { ...previous[family], typed: event.target.value } }))} /></label>
          <Button type="submit" variant="secondary" disabled={state.pending || !searching}>{t("videoLibrary.find")}</Button>
        </form>}
        <div className="mt-1 flex flex-wrap items-center gap-2 text-meta text-ink-2" role="status">
          {last && <span>{t("videoLibrary.shown", { loaded: formatNumber(items.length), total: formatNumber(last.total) })}</span>}
          {state.pending && <span>{t("videoLibrary.loading")}</span>}
          {state.dropped && <span>{t("videoLibrary.optionWindow")}</span>}
          {state.failed ? <><span>{t("videoLibrary.optionsError")}</span><Button variant="ghost" onClick={() => void load(family, 0, state.search)}>{t("videoLibrary.refreshOptions")}</Button></> : last && last.nextOffset !== null && <Button variant="ghost" disabled={state.pending || searching} onClick={() => void load(family, last.nextOffset!, state.search)}>{t("videoLibrary.moreOptions")}</Button>}
        </div>
        </div>}
      </details>;
    })}
    <NaturalLibraryQuery path={path} genres={genres} search={search} onChange={onChange} />
    <p className="text-meta text-ink-2">{t("videoLibrary.countsMeaning")}</p>
  </section>;
}
