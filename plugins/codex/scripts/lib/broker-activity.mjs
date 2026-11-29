import process from "node:process";

export function isRunningBrokerJob(job) {
  if (job.status !== "running" || job.kind === "in-app" || job.request?.inApp) {
    return false;
  }
  if (!Number.isInteger(job.pid) || job.pid <= 0) {
    return false;
  }
  try {
    process.kill(job.pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
