import { createContext } from "react";

/** A single opt-in nested editor; the host always remains inside its dialog focus trap. */
export const NestedDialogFooterContext = createContext<{ host: HTMLDivElement | null; mobile: boolean; setActive: (active: boolean) => void } | null>(null);
