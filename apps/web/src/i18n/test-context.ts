/** Execute extracted production callbacks with their real catalog dependencies available. */
import { runInNewContext as runVm, type Context, type RunningCodeOptions } from "node:vm";
import { t } from "./messages.js";
import { applicationReason, applicationDisplayMessage } from "./application-message.js";

export function runInNewContext(code: string, context: Context = {}, options?: RunningCodeOptions) {
  return runVm(code, { t, tr: t, applicationReason, applicationDisplayMessage, ...context }, options);
}
