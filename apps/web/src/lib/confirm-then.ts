/** Runs `action` only after an explicit yes to `question`; answers whether it ran. */
export async function confirmThen(
  ask: (question: string) => Promise<boolean>,
  question: string,
  action: () => void
): Promise<boolean> {
  if (!(await ask(question))) return false;
  action();
  return true;
}
