import { Link } from "@tanstack/react-router";
import { t } from "../i18n/messages.js";
import { linkablePersonName } from "../lib/people.js";

/** SN110: a maker's name on a detail page opens their page with all their work in the library. */
export function PersonLink({ name }: { name: string | null | undefined }) {
  const target = linkablePersonName(name);
  if (!target) return name ? <>{name}</> : null;
  return (
    <Link
      to="/person"
      search={{ name: target }}
      aria-label={t("person.linkLabel", { name: target })}
      className="text-accent underline decoration-accent/40 underline-offset-4 hover:decoration-accent"
    >
      {target}
    </Link>
  );
}
