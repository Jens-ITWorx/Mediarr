import { useId, useState, type KeyboardEvent } from "react";
import { t } from "../i18n/messages.js";
import { editionTabs, initialEditionTab } from "../lib/edition-tabs.js";
import { MediaFileDetails, type MediaFile } from "./MediaFileDetails.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";

/**
 * FS035: the Files section of a movie with several editions — one tab per edition (Theatrical,
 * Extended, Director's Cut) saying whether it is followed, with that edition's own files. A movie
 * with one edition keeps the plain list.
 */
export function EditionFileTabs({
  editions,
  expectedRuntimeMinutes,
  readReady = false,
}: {
  editions: readonly { id: string; name: string | null; isDefault: boolean; monitored?: unknown; files: MediaFile[] }[];
  expectedRuntimeMinutes?: number | null | undefined;
  readReady?: boolean;
}) {
  const tabs = editionTabs(editions);
  const base = useId();
  const [chosen, setChosen] = useState<string | null>(null);
  const active = initialEditionTab(tabs, chosen);
  if (!tabs.length)
    return (
      <MediaFileDetails files={editions.flatMap((edition) => edition.files)} expectedRuntimeMinutes={expectedRuntimeMinutes} readReady={readReady} />
    );
  const current = tabs.find((tab) => tab.id === active) ?? tabs[0]!;
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next =
      event.key === "ArrowRight"
        ? (index + 1) % tabs.length
        : event.key === "ArrowLeft"
          ? (index - 1 + tabs.length) % tabs.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? tabs.length - 1
              : -1;
    if (next < 0) return;
    event.preventDefault();
    setChosen(tabs[next]!.id);
    document.getElementById(`${base}-tab-${next}`)?.focus();
  };
  return (
    <div>
      <div role="tablist" aria-label={t("fs035.editions")} className="mb-3 flex flex-wrap gap-1 border-b border-rule">
        {tabs.map((tab, index) => {
          const selected = tab.id === current.id;
          return (
            <Button
              key={tab.id}
              id={`${base}-tab-${index}`}
              variant="ghost"
              role="tab"
              aria-selected={selected}
              aria-controls={`${base}-panel`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setChosen(tab.id)}
              onKeyDown={(event) => onKeyDown(event, index)}
              className={`rounded-none border-b-2 ${selected ? "border-accent text-ink" : "border-transparent text-ink-2"}`}
            >
              <span>{tab.name ?? t("fs035.standardEdition")}</span>
              <span className="inline-flex items-center gap-0.5 text-meta text-ink-3">
                <UiIcon
                  name={tab.followed === true ? "bookmark_added" : tab.followed === false ? "bookmark" : "help"}
                  className="text-meta"
                />
                {tab.followed === true
                  ? t("fs035.followed")
                  : tab.followed === false
                    ? t("fs035.notFollowed")
                    : t("fs035.followUnknown")}
              </span>
              <span className="text-meta text-ink-3">{t("fs035.fileCount", { count: tab.presentCount })}</span>
            </Button>
          );
        })}
      </div>
      <div id={`${base}-panel`} role="tabpanel" aria-labelledby={`${base}-tab-${tabs.indexOf(current)}`}>
        <MediaFileDetails files={current.files} expectedRuntimeMinutes={expectedRuntimeMinutes} readReady={readReady} />
      </div>
    </div>
  );
}
