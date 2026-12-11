/**
 * SN080: a plain estimate of how strong a new admin password is, shown while you type it at
 * installation. The server's own rule (at least 10 characters) stays the hard limit; this only helps
 * choose a better one. Length counts most; a mix of character kinds and no long repeats add to it.
 */
export const PASSWORD_MIN_LENGTH = 10;

export type PasswordStrength = "short" | "weak" | "fair" | "strong";

export function passwordStrength(password: string): PasswordStrength {
  if (password.length < PASSWORD_MIN_LENGTH) return "short";
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z\d]/].filter((kind) => kind.test(password)).length;
  const distinct = new Set(password).size;
  const repetitive = distinct <= 3 || /(.)\1{3,}/.test(password);
  let score = password.length >= 16 ? 2 : password.length >= 12 ? 1 : 0;
  score += kinds >= 3 ? 1 : 0;
  score += password.length >= 20 ? 1 : 0;
  if (repetitive) score = Math.min(score, 0);
  return score >= 3 ? "strong" : score >= 1 ? "fair" : "weak";
}
