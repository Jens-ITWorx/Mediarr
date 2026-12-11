export async function plan() {
  const chunk = "FATAL ERROR: ".repeat(4096);
  for (;;) {
    if (!process.stderr.write(chunk))
      await new Promise((resolve) => process.stderr.once("drain", resolve));
  }
}
