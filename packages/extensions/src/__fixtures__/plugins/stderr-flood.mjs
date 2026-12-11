export async function plan() {
  const chunk = "x".repeat(64 * 1024);
  for (;;) {
    if (!process.stderr.write(chunk))
      await new Promise((resolve) => process.stderr.once("drain", resolve));
  }
}
