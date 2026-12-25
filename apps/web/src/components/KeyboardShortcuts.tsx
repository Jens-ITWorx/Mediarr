import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  EDITOR_SHORTCUTS,
  SHORTCUTS,
  applyShortcutOverrides,
  filterShortcuts,
  findPageSearchField,
  isTypingTarget,
  normalizeShortcutKeys,
  resolveShortcut,
  shortcutConflict,
} from "../lib/shortcuts.js";
import { useShellPreferences } from "../lib/shell-preferences.js";
import { Button, TextInput } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { t } from "../i18n/messages.js";

/** SN059: changing the keys of one shortcut, with a conflict check before it is kept. */
function ShortcutEditor({
  defaultKeys,
  effective,
  onSave,
  onCancel,
}: {
  defaultKeys: string;
  effective: ReturnType<typeof applyShortcutOverrides>;
  onSave: (keys: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState("");
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.focus(), []);
  const keys = normalizeShortcutKeys(value);
  const conflict = keys ? shortcutConflict(effective, defaultKeys, keys) : null;
  const error = value.trim() === "" ? null : !keys ? t("shortcuts.own.invalid") : conflict ? t("shortcuts.own.conflict", { action: conflict.description }) : null;
  return (
    <div className="col-span-2 grid gap-1 border-l-2 border-accent/60 pb-2 pl-2">
      <span className="flex flex-wrap items-center gap-2">
        <TextInput
          ref={field}
          aria-label={t("shortcuts.own.field")}
          placeholder={t("shortcuts.own.placeholder")}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && keys && !conflict) onSave(keys);
          }}
          className="w-32"
        />
        <Button onClick={() => keys && !conflict && onSave(keys)} disabled={!keys || Boolean(conflict)}>
          {t("shortcuts.own.save")}
        </Button>
        <Button variant="ghost" onClick={onCancel}>{t("shortcuts.own.cancel")}</Button>
      </span>
      <span role={error ? "alert" : undefined} className={`text-meta ${error ? "text-danger" : "text-ink-3"}`}>
        {error ?? t("shortcuts.own.hint")}
      </span>
    </div>
  );
}

/** Global shortcut listener plus the `?` help dialog listing every shortcut. */
export function KeyboardShortcuts({ onPalette }: { onPalette: () => void }) {
  const navigate = useNavigate();
  const [help, setHelp] = useState(false);
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  // SN059: the account's own keys replace the defaults everywhere, including this overview
  const { prefs, update } = useShellPreferences();
  const overrides = prefs.shortcuts;
  const effective = useMemo(() => applyShortcutOverrides(overrides), [overrides]);
  const effectiveRef = useRef(effective);
  effectiveRef.current = effective;
  // SN056: the waiting prefix is shown, so a pressed g visibly waits for its second key.
  const [waiting, setWaiting] = useState<string | null>(null);
  const pending = useRef<{ key: string; at: number } | null>(null);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setWaiting(null), 1500);
    return () => window.clearTimeout(timer);
  }, [waiting]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey)
        return;
      if (isTypingTarget(event.target)) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      // A prefix waits at most 1.5s for its second key.
      const prefix =
        pending.current && Date.now() - pending.current.at < 1500 ? pending.current.key : null;
      const result = resolveShortcut(prefix, event.key, effectiveRef.current);
      pending.current = result.pending ? { key: result.pending, at: Date.now() } : null;
      setWaiting(result.pending);
      if (!result.action) return;
      event.preventDefault();
      if (result.action.kind === "help") {
        setFilter("");
        setHelp(true);
      }
      else if (result.action.kind === "palette") onPalette();
      else if (result.action.kind === "filter") {
        const field = findPageSearchField<HTMLInputElement>(document.querySelector("main"));
        if (field) {
          field.focus();
          field.select?.();
        } else onPalette();
      }
      else void navigate({ to: result.action.to });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate, onPalette]);
  const rows = effective.map((shortcut, index) => ({ ...shortcut, defaultKeys: SHORTCUTS[index]!.keys, editable: true }));
  const shown = filterShortcuts([...rows, ...EDITOR_SHORTCUTS.map((shortcut) => ({ ...shortcut, defaultKeys: shortcut.keys, editable: false }))], filter);
  const setOwn = (defaultKeys: string, keys: string | null) => {
    const next = { ...(overrides ?? {}) };
    if (keys === null || keys === defaultKeys) delete next[defaultKeys];
    else next[defaultKeys] = keys;
    update({ shortcuts: next });
    setEditing(null);
  };
  return (
    <>
    {waiting && (
      <p
        role="status"
        className="pointer-events-none fixed bottom-[calc(var(--strip-height)+1rem)] right-4 z-[70] rounded-control bg-overlay px-3 py-1.5 text-meta text-ink-2 shadow-e3"
      >
        <kbd className="mr-1 rounded-control border border-rule bg-raised px-1 text-meta">{waiting}</kbd>
        {t("shortcuts.waiting")}
      </p>
    )}
    <WorkspaceDialog
      open={help}
      onClose={() => { setHelp(false); setEditing(null); }}
      title={t("keyboardShortcuts.keyboardShortcuts")}
      description={t("keyboardShortcuts.shortcutsWorkAnywhereExceptWhile")}
      width="lg"
    >
      <TextInput
        type="search"
        aria-label={t("shortcuts.filter")}
        placeholder={t("shortcuts.filter")}
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
        className="mb-3"
      />
      {shown.length === 0 && <p className="text-meta text-ink-3">{t("shortcuts.none")}</p>}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-ui">
        {shown.map((shortcut) => (
          <div key={shortcut.defaultKeys} className="contents">
            <dt>
              {shortcut.keys.split(" ").map((key, index) => (
                <kbd
                  key={index}
                  className="mr-1 rounded-control border border-rule bg-raised px-1 text-meta"
                >
                  {key}
                </kbd>
              ))}
            </dt>
            <dd className="flex flex-wrap items-center justify-between gap-x-2 text-ink-2">
              <span>
                {shortcut.description}
                {shortcut.keys !== shortcut.defaultKeys && (
                  <span className="text-meta text-ink-3"> · {t("shortcuts.own.was", { keys: shortcut.defaultKeys })}</span>
                )}
              </span>
              {shortcut.editable && editing !== shortcut.defaultKeys && (
                <span className="flex gap-1">
                  <Button variant="ghost" aria-label={t("shortcuts.own.changeFor", { action: shortcut.description })} onClick={() => setEditing(shortcut.defaultKeys)}>
                    {t("shortcuts.own.change")}
                  </Button>
                  {shortcut.keys !== shortcut.defaultKeys && (
                    <Button variant="ghost" aria-label={t("shortcuts.own.resetFor", { action: shortcut.description })} onClick={() => setOwn(shortcut.defaultKeys, null)}>
                      {t("shortcuts.own.reset")}
                    </Button>
                  )}
                </span>
              )}
            </dd>
            {editing === shortcut.defaultKeys && (
              <ShortcutEditor
                defaultKeys={shortcut.defaultKeys}
                effective={effective}
                onSave={(keys) => setOwn(shortcut.defaultKeys, keys)}
                onCancel={() => setEditing(null)}
              />
            )}
          </div>
        ))}
      </dl>
      <p className="mt-3 text-meta text-ink-3">{t("shortcuts.own.saved")}</p>
    </WorkspaceDialog>
    </>
  );
}
