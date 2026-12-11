/** Native selection/acknowledgement control; deliberately distinct from a boolean settings toggle. */
export function ReviewCheckbox({ checked, onChange, disabled, label, className = "" }: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label: string;
  className?: string;
}) {
  return <label className={`flex min-w-0 items-start gap-2 ${className}`}>
    <input type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} className="mt-1 h-4 w-4 shrink-0 accent-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent" />
    <span className="min-w-0 break-words">{label}</span>
  </label>;
}
