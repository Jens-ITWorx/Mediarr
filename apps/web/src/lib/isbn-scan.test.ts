import { describe, expect, it } from "vitest";
import { canScanIsbn, isbnFromBarcode } from "./isbn-scan.js";

describe("ISBN from a scanned barcode (MA075)", () => {
  it("accepts Bookland EAN-13 numbers with a valid check digit", () => {
    expect(isbnFromBarcode("9780306406157")).toBe("9780306406157");
    expect(isbnFromBarcode("979-10-90636-07-1")).toBe("9791090636071");
  });

  it("rejects other barcodes and misreads", () => {
    expect(isbnFromBarcode("9780306406158")).toBeNull(); // wrong check digit
    expect(isbnFromBarcode("5012345678900")).toBeNull(); // a grocery EAN
    expect(isbnFromBarcode("90311")).toBeNull(); // price add-on
    expect(isbnFromBarcode("")).toBeNull();
    expect(isbnFromBarcode(null)).toBeNull();
  });

  it("offers scanning only where EAN-13 detection and the camera exist", async () => {
    const camera = { mediaDevices: { getUserMedia: () => undefined } };
    class Detector {
      static getSupportedFormats = async () => ["qr_code", "ean_13"];
    }
    class QrOnly {
      static getSupportedFormats = async () => ["qr_code"];
    }
    expect(await canScanIsbn({ BarcodeDetector: Detector, navigator: camera })).toBe(true);
    expect(await canScanIsbn({ BarcodeDetector: QrOnly, navigator: camera })).toBe(false);
    expect(await canScanIsbn({ navigator: camera })).toBe(false);
    expect(await canScanIsbn({ BarcodeDetector: Detector, navigator: {} })).toBe(false);
  });
});
