export async function plan() {
  process.stderr.write("FATAL ERROR: Reached heap limit Allocation failed - JavaScript ");
  await new Promise((resolve) => setTimeout(resolve, 10));
  process.stderr.write("heap out of memory\n");
  await new Promise(() => {
    setInterval(() => {}, 1000);
  });
}
