import { useId, useState, type KeyboardEvent, type RefObject } from "react";
import { t } from "../i18n/messages.js";

export interface NamingToken {
  name: string;
  description: string;
  example: string;
}

/** The open `{partial` token at the cursor, if the cursor is inside an unclosed brace. */
export function tokenQueryAt(
  value: string,
  cursor: number
): { start: number; query: string } | null {
  const before = value.slice(0, cursor);
  const start = before.lastIndexOf("{");
  if (start < 0 || before.lastIndexOf("}") > start) return null;
  const query = before.slice(start + 1);
  // In the middle of an existing token (or its :00 pad) there is nothing to complete.
  if (/^[A-Za-z0-9]/.test(value.slice(cursor))) return null;
  return /^[A-Za-z0-9]*$/.test(query) ? { start, query } : null;
}

/**
 * Replace `{partial` (`complete`) or insert at the cursor/selection (`insert`) with `{Token}`.
 * Completing absorbs the rest of the token being edited, keeping a `:00` pad; inserting never
 * touches the text around the selection.
 */
export function insertToken(
  value: string,
  range: { start: number; end: number },
  name: string,
  mode: "complete" | "insert" = "complete"
): { value: string; cursor: number } {
  let end = range.end;
  let pad = "";
  if (mode === "complete") {
    const rest = /^[A-Za-z0-9]*(:0+)?\}/.exec(value.slice(range.end));
    if (rest) {
      end = range.end + rest[0].length;
      pad = rest[1] ?? "";
    }
  }
  const text = `{${name}${pad}}`;
  return {
    value: value.slice(0, range.start) + text + value.slice(end),
    cursor: range.start + text.length,
  };
}

export function matchingTokens(tokens: NamingToken[], query: string): NamingToken[] {
  const q = query.toLowerCase();
  return tokens
    .filter((token) => token.name.toLowerCase().includes(q))
    .sort((a, b) => {
      const ap = a.name.toLowerCase().startsWith(q) ? 0 : 1;
      const bp = b.name.toLowerCase().startsWith(q) ? 0 : 1;
      return ap - bp || a.name.localeCompare(b.name);
    });
}

/**
 * Token autocomplete for a naming template input: typing `{` lists the domain's tokens (arrow keys,
 * Enter/Tab to insert, Escape to close), and every token is also an insertable chip with its example.
 */
export function useNamingTokenAssist({
  tokens,
  value,
  inputRef,
  onChange,
}: {
  tokens: NamingToken[];
  value: string;
  inputRef: RefObject<HTMLInputElement | null>;
  onChange: (next: string) => void;
}) {
  const listId = useId();
  const [cursor, setCursor] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const open = cursor === null || dismissed ? null : tokenQueryAt(value, cursor);
  const options = open ? matchingTokens(tokens, open.query).slice(0, 8) : [];
  const shown = options.length > 0;

  const apply = (
    name: string,
    range: { start: number; end: number },
    mode: "complete" | "insert" = "complete"
  ) => {
    const next = insertToken(value, range, name, mode);
    onChange(next.value);
    setCursor(null);
    setActive(0);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(next.cursor, next.cursor);
    });
  };
  const track = () => {
    setCursor(inputRef.current?.selectionStart ?? null);
    setDismissed(false);
  };
  const inputProps = {
    role: "combobox" as const,
    "aria-autocomplete": "list" as const,
    "aria-expanded": shown,
    "aria-controls": listId,
    "aria-activedescendant": shown ? `${listId}-${active}` : undefined,
    onSelect: track,
    onKeyUp: (event: KeyboardEvent<HTMLInputElement>) => {
      if (!["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(event.key)) track();
    },
    onBlur: () => setCursor(null),
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (!shown || !open || cursor === null) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActive((current) => (current + step + options.length) % options.length);
      } else if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        apply(options[Math.min(active, options.length - 1)]!.name, {
          start: open.start,
          end: cursor,
        });
      } else if (event.key === "Escape") {
        event.preventDefault();
        setDismissed(true);
      }
    },
  };
  const insertAtCursor = (name: string) => {
    const at = inputRef.current?.selectionStart ?? value.length;
    const end = inputRef.current?.selectionEnd ?? at;
    apply(name, { start: at, end }, "insert");
  };
  const suggestions = (
    <ul
      id={listId}
      role="listbox"
      aria-label={t("namingTokenAssist.namingTokens")}
      hidden={!shown}
      className="z-10 mt-1 max-h-56 w-[28rem] max-w-full overflow-y-auto rounded-control border border-rule-strong bg-raised text-meta shadow-e3"
    >
      {options.map((token, index) => (
        <li
          key={token.name}
          id={`${listId}-${index}`}
          role="option"
          aria-selected={index === active}
          onMouseDown={(event) => {
            event.preventDefault();
            if (open && cursor !== null) apply(token.name, { start: open.start, end: cursor });
          }}
          className={`flex cursor-pointer justify-between gap-3 px-2 py-1 ${index === active ? "bg-interactive text-ink" : "text-ink-2"}`}
        >
          <span className="">{`{${token.name}}`}</span>
          <span className="truncate text-ink-3">{token.description}</span>
        </li>
      ))}
    </ul>
  );
  const chips = (
    <div role="group" aria-label={t("namingTokenAssist.insertANamingToken")} className="flex flex-wrap gap-1 pt-1">
      {tokens.map((token) => (
        <button
          key={token.name}
          type="button"
          title={`${token.description} · e.g. ${token.example}`}
          onClick={() => insertAtCursor(token.name)}
          className="min-h-11 rounded-control border border-rule px-1.5 py-0.5 text-meta text-ink-2 hover:border-rule-strong hover:text-ink md:min-h-0"
        >
          {`{${token.name}}`}
        </button>
      ))}
    </div>
  );
  return { inputProps, suggestions, chips };
}
