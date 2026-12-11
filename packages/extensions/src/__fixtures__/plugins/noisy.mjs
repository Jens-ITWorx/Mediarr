export function plan() {
  console.log("debug output from a chatty plugin");
  // there is no IPC channel into the server to abuse
  if (typeof process.send === "function") process.send(null);
  return [];
}
