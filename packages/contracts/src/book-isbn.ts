/** Validate stated ISBN syntax/check digits and compare ISBN-10 via its ISBN-13 equivalent.
 * This does not verify publisher registration or authorize an Edition identity change. */
export function canonicalBookIsbn(value: string | null | undefined): string | null {
  if (!value) return null;
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(value)) return null;
  const v = value.replace(/[\s-]/gu, "").toUpperCase();
  if (/^\d{9}[\dX]$/.test(v)) {
    const sum = [...v].reduce(
      (total, digit, index) => total + (digit === "X" ? 10 : Number(digit)) * (10 - index),
      0
    );
    if (sum % 11 !== 0) return null;
    const body = `978${v.slice(0, 9)}`;
    const weighted = [...body].reduce(
      (total, digit, index) => total + Number(digit) * (index % 2 === 0 ? 1 : 3),
      0
    );
    return `${body}${(10 - (weighted % 10)) % 10}`;
  }
  if (!/^97[89]\d{10}$/.test(v)) return null;
  const sum = [...v].reduce(
    (total, digit, index) => total + Number(digit) * (index % 2 === 0 ? 1 : 3),
    0
  );
  return sum % 10 === 0 ? v : null;
}
