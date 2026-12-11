/** Locally served Material Symbols; the adjacent label supplies accessible meaning. */
export function UiIcon({ name, className = "" }: { name: string; className?: string }) {
  // Audit W19: no inline font-size — it overrode every size utility a caller passed. The 18px
  // default comes from `.material-symbols-outlined` in the base layer, so `text-meta` wins.
  return (
    <span
      aria-hidden="true"
      className={`material-symbols-outlined shrink-0 ${className}`}
      style={{ fontFamily: '"Material Symbols Outlined"', fontWeight: 400, lineHeight: 1 }}
    >
      {name}
    </span>
  );
}
