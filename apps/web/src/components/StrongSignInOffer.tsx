import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useSession } from "../auth.js";
import { clearFreshSetup, isFreshSetup, showsStrongSignInOffer } from "../lib/sign-in-flow.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";

/**
 * SN079: right after the first administrator account is created, one screen offers to add strong
 * sign-in for this device. In Mediarr a passkey follows an authenticator app (the server requires it
 * before a passkey can be registered), so the screen says so and leads to Security. Skip closes it
 * for good on this tab. Returns null when not applicable; `children` render otherwise.
 */
export function StrongSignInOffer({ children }: { children: React.ReactNode }) {
  const session = useSession();
  const navigate = useNavigate();
  const [fresh, setFresh] = useState(() => isFreshSetup());
  const data = session.data;
  if (!data || data.mfaEnrollmentRequired || !showsStrongSignInOffer(fresh, data.user.role, data.mfaRequired)) return <>{children}</>;
  const close = () => {
    clearFreshSetup();
    setFresh(false);
  };
  return (
    <div className="mx-auto max-w-xl px-4 py-10">
      <section aria-labelledby="strong-sign-in-title" className="rounded-panel border border-rule bg-raised p-6 shadow-e1">
        <p className="flex items-center gap-2 text-label uppercase tracking-label text-accent">
          <UiIcon name="passkey" />
          {t("sn079.eyebrow")}
        </p>
        <h1 id="strong-sign-in-title" className="mt-2 text-title font-semibold">{t("sn079.title")}</h1>
        <p className="mt-2 text-ui text-ink-2">{t("sn079.body")}</p>
        <p className="mt-2 text-meta text-ink-3">{t("sn079.order")}</p>
        <div className="mt-5 flex flex-wrap gap-2">
          <Button
            variant="primary"
            onClick={() => {
              close();
              void navigate({ to: "/security" });
            }}
          >
            {t("sn079.setUp")}
          </Button>
          <Button variant="ghost" onClick={close}>{t("sn079.skip")}</Button>
        </div>
        <p className="mt-3 text-meta text-ink-3">{t("sn079.later")}</p>
      </section>
    </div>
  );
}
