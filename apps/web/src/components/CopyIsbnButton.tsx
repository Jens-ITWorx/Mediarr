import { t } from "../i18n/messages.js";
import { copyableIsbn } from "../lib/isbn-copy.js";
import { toast } from "./ToastHost.js";
import { Button } from "./ui/index.js";

/** OM044: copy an edition's ISBN; nothing renders for a value that is not a valid ISBN. */
export function CopyIsbnButton({ isbn }: { isbn: string | null | undefined }) {
  const value = copyableIsbn(isbn);
  if (!value || typeof navigator === "undefined" || !navigator.clipboard) return null;
  return (
    <Button
      variant="ghost"
      className="px-1.5 text-meta"
      aria-label={t("copyIsbn.label", { isbn: value })}
      onClick={() => {
        void navigator.clipboard
          .writeText(value)
          .then(() => toast({ title: t("copyIsbn.copied", { isbn: value }) }))
          .catch(() => toast({ title: t("copyIsbn.failed"), tone: "danger" }));
      }}
    >
      {t("copyIsbn.copy")}
    </Button>
  );
}
