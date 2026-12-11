import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { phoneLinkUrl, pushNeedsHttps, reachableFromPhone, securityPhoneLink } from "../lib/phone-link.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

/**
 * SN072 — a QR code to this Mediarr's notification settings, for the phone. It encodes only the
 * address (no code, token or secret); on the phone you sign in normally, allow notifications and
 * send yourself a test notification there. Rendered locally, nothing is sent anywhere.
 */
export function PhoneQrLink({ purpose = "notifications" }: { purpose?: "notifications" | "security" }) {
  const [shown, setShown] = useState(false);
  const [failed, setFailed] = useState(false);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const { origin, hostname, protocol } =
    typeof window === "undefined" ? { origin: "", hostname: "localhost", protocol: "http:" } : window.location;
  const security = purpose === "security" ? securityPhoneLink(origin) : null;
  const url = security ? security.url : phoneLinkUrl(origin);
  const reachable = security ? security.state === "ready" : reachableFromPhone(hostname);
  useEffect(() => {
    if (!shown || !reachable || !url || !canvas.current) return;
    setFailed(false);
    void QRCode.toCanvas(canvas.current, url, { width: 176, margin: 1 }).catch(() => setFailed(true));
  }, [shown, reachable, url]);
  if (security && security.state !== "ready") return <div className="mt-2 space-y-2 text-meta"><p className="text-warning">{t(security.state === "insecure" ? "phoneSecurity.insecure" : security.state === "loopback" ? "phoneSecurity.loopback" : "phoneSecurity.invalid")}</p><p className="text-ink-3">{t("phoneSecurity.loginRequired")}</p></div>;
  return (
    <div className={purpose === "security" ? "mt-2 grid gap-2 text-meta" : "mt-2 grid gap-2 pl-10 text-meta"}>
      <div>
        <Button variant="ghost" onClick={() => setShown((value) => !value)} aria-expanded={shown}>
          {shown ? t(purpose === "security" ? "phoneSecurity.hide" : "phoneQr.hide") : t(purpose === "security" ? "phoneSecurity.show" : "phoneQr.show")}
        </Button>
      </div>
      {shown && (
        <div className="flex flex-wrap items-start gap-4">
          {reachable ? (
            <canvas ref={canvas} role="img" aria-label={t(purpose === "security" ? "phoneSecurity.label" : "phoneQr.label")} className="rounded-control bg-white p-2" />
          ) : (
            <p className="max-w-md text-warning">{t("phoneQr.loopback")}</p>
          )}
          <div className="grid max-w-md gap-1 text-ink-2">
            <p>{t(purpose === "security" ? "phoneSecurity.steps" : "phoneQr.steps")}</p>
            {purpose === "security" && <p className="text-ink-3">{t("phoneSecurity.reachability")}</p>}
            <p className="break-all text-ink">{url}</p>
            {pushNeedsHttps(protocol, hostname) && <p className="text-warning">{t("phoneQr.https")}</p>}
            {failed && <p role="alert" className="text-danger">{t("phoneQr.failed")}</p>}
          </div>
        </div>
      )}
    </div>
  );
}
