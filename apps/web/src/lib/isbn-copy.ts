/**
 * OM044: the ISBN an operator can copy from a book edition. Hyphens and spaces are stripped; only a
 * value whose ISBN-10 or ISBN-13 check digit is valid is offered, so a mangled stored value is never
 * copied as if it were a real ISBN.
 */
export function copyableIsbn(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const compact = value.replace(/[\s-]/g, "").toUpperCase();
  if (/^\d{13}$/.test(compact)) {
    let sum = 0;
    for (let i = 0; i < 12; i += 1) sum += Number(compact[i]) * (i % 2 ? 3 : 1);
    return (10 - (sum % 10)) % 10 === Number(compact[12]) ? compact : null;
  }
  if (/^\d{9}[\dX]$/.test(compact)) {
    let sum = 0;
    for (let i = 0; i < 10; i += 1) {
      const digit = compact[i] === "X" ? 10 : Number(compact[i]);
      sum += digit * (10 - i);
    }
    return sum % 11 === 0 ? compact : null;
  }
  return null;
}
