import { execSync } from "node:child_process";
export function plan() {
  execSync("echo hi");
  return [];
}
