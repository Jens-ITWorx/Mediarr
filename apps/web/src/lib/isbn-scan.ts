/**
 * MA075: a book's barcode is an EAN-13 in the "Bookland" ranges 978 and 979; that number is the
 * ISBN-13. Anything else the camera sees (a price add-on, a shop label, a misread) is ignored, and a
 * number with a wrong check digit is never searched for.
 */
export function isbnFromBarcode(raw: string | null | undefined): string | null {
  const digits = (raw ?? "").replace(/[\s-]/g, "");
  if (!/^97[89]\d{10}$/.test(digits)) return null;
  const sum = digits
    .slice(0, 12)
    .split("")
    .reduce((total, digit, index) => total + Number(digit) * (index % 2 ? 3 : 1), 0);
  const check = (10 - (sum % 10)) % 10;
  return check === Number(digits[12]) ? digits : null;
}

interface DetectorClass {
  new (options?: { formats?: string[] }): unknown;
  getSupportedFormats?: () => Promise<string[]>;
}

/** Whether this browser can read EAN-13 barcodes from the camera (BarcodeDetector + getUserMedia). */
export async function canScanIsbn(scope: {
  BarcodeDetector?: DetectorClass;
  navigator?: { mediaDevices?: { getUserMedia?: unknown } };
}): Promise<boolean> {
  const Detector = scope.BarcodeDetector;
  if (!Detector || typeof scope.navigator?.mediaDevices?.getUserMedia !== "function") return false;
  try {
    const formats = (await Detector.getSupportedFormats?.()) ?? [];
    return formats.includes("ean_13");
  } catch {
    return false;
  }
}
