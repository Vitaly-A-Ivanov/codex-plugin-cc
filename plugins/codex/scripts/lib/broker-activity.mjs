import { getProcessLiveness } from "./process.mjs";

export function isRunningBrokerJob(job) {
  if (job.status !== "running" || job.kind === "in-app" || job.request?.inApp) {
    return false;
  }
  return getProcessLiveness(job.pid) === true;
}
