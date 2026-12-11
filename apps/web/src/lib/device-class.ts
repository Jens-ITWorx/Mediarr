/**
 * MA043: a phone with few cores or little memory renders the frosted bars as a solid surface
 * (`data-low-power` on <html>); blurring what scrolls beneath them costs such a device frames.
 */
export function isLowPowerDevice(device: {
  hardwareConcurrency?: number | undefined;
  deviceMemory?: number | undefined;
}): boolean {
  const cores = device.hardwareConcurrency;
  const memory = device.deviceMemory;
  return (typeof cores === "number" && cores > 0 && cores <= 4) || (typeof memory === "number" && memory > 0 && memory <= 2);
}

export function markLowPowerDevice(): void {
  if (typeof navigator === "undefined" || typeof document === "undefined") return;
  const device = navigator as Navigator & { deviceMemory?: number };
  document.documentElement.toggleAttribute(
    "data-low-power",
    isLowPowerDevice({ hardwareConcurrency: device.hardwareConcurrency, deviceMemory: device.deviceMemory })
  );
}
