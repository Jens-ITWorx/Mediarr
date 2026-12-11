import { useEffect, useRef, useState } from "react";
import { t } from "../i18n/messages.js";
import { canScanIsbn, isbnFromBarcode } from "../lib/isbn-scan.js";
import { UiIcon } from "./UiIcon.js";
import { Button } from "./ui/index.js";

interface Detector {
  detect(source: HTMLVideoElement): Promise<{ rawValue: string }[]>;
}
type DetectorConstructor = new (options: { formats: string[] }) => Detector;

const SCAN_INTERVAL_MS = 250;

/**
 * MA075: "Scan" next to the book search. It reads the barcode on the back of a book with the camera
 * (BarcodeDetector) and hands the ISBN to the search. Shown only where the browser can do this;
 * the camera runs only while the viewfinder is open and stops when a number is found or on Cancel.
 */
export function ScanIsbnButton({ onDetected }: { onDetected: (isbn: string) => void }) {
  const [supported, setSupported] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    void canScanIsbn(window as never).then((value) => {
      if (live) setSupported(value);
    });
    return () => {
      live = false;
    };
  }, []);
  if (!supported) return null;
  return open ? (
    <Viewfinder
      onCancel={() => setOpen(false)}
      onDetected={(isbn) => {
        setOpen(false);
        onDetected(isbn);
      }}
    />
  ) : (
    <Button variant="secondary" onClick={() => setOpen(true)}>
      <UiIcon name="barcode_scanner" />
      {t("vima.isbnScan.scan")}
    </Button>
  );
}

function Viewfinder({ onDetected, onCancel }: { onDetected: (isbn: string) => void; onCancel: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const found = useRef(onDetected);
  found.current = onDetected;

  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer: number | undefined;
    let stopped = false;
    const Detector = (window as unknown as { BarcodeDetector: DetectorConstructor }).BarcodeDetector;
    const detector = new Detector({ formats: ["ean_13"] });
    const scan = async () => {
      if (stopped || !video.current) return;
      try {
        for (const code of await detector.detect(video.current)) {
          const isbn = isbnFromBarcode(code.rawValue);
          if (isbn) {
            stopped = true;
            found.current(isbn);
            return;
          }
        }
      } catch {
        /* a frame that could not be read; the next one may */
      }
      timer = window.setTimeout(() => void scan(), SCAN_INTERVAL_MS);
    };
    void navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" }, audio: false })
      .then(async (media) => {
        if (stopped) {
          media.getTracks().forEach((track) => track.stop());
          return;
        }
        stream = media;
        if (!video.current) return;
        video.current.srcObject = media;
        await video.current.play().catch(() => undefined);
        void scan();
      })
      .catch((error: unknown) => {
        setProblem(
          error instanceof DOMException && error.name === "NotAllowedError"
            ? t("vima.isbnScan.denied")
            : t("vima.isbnScan.noCamera")
        );
      });
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  return (
    <div className="grid gap-2 rounded-panel border border-rule bg-raised p-3" role="group" aria-label={t("vima.isbnScan.viewfinder")}>
      {problem ? (
        <p role="alert" className="text-ui text-danger">
          {problem}
        </p>
      ) : (
        <>
          <video
            ref={video}
            muted
            playsInline
            aria-hidden="true"
            className="aspect-video w-full rounded-control bg-deep object-cover"
          />
          <p role="status" className="text-meta text-ink-2">
            {t("vima.isbnScan.hint")}
          </p>
        </>
      )}
      <div>
        <Button variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
      </div>
    </div>
  );
}
