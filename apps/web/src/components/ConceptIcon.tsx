import { conceptIcon, type IconConcept } from "../lib/icon-dictionary.js";
import { UiIcon } from "./UiIcon.js";

/** VI119: the dictionary icon for a concept; automatic search carries a small bolt on the magnifier. */
export function ConceptIcon({ concept, className = "" }: { concept: IconConcept; className?: string }) {
  const { icon, badge } = conceptIcon(concept);
  if (!badge) return <UiIcon name={icon} className={className} />;
  return (
    <span aria-hidden="true" className={`relative inline-flex shrink-0 ${className}`}>
      <UiIcon name={icon} />
      <UiIcon name={badge} className="absolute -bottom-1 -right-1 text-meta" />
    </span>
  );
}
