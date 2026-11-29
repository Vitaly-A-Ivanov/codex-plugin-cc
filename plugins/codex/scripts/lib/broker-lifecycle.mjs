import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isRunningBrokerJob } from "./broker-activity.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { codexChildEnv, resolveCodexBinary } from "./codex-binary.mjs";
import { terminateProcessTree } from "./process.mjs";
import { listJobs, resolveStateDir } from "./state.mjs";

export const PID_FILE_ENV = "CODEX_COMPANION_APP_SERVER_PID_FILE";
export const LOG_FILE_ENV = "CODEX_COMPANION_APP_SERVER_LOG_FILE";
const BROKER_STATE_FILE = "broker.json";
const DEFAULT_BROKER_IDLE_MS = 1800000;

export function getBrokerIdleMs(env = process.env) {
  const value = Number(env.CODEX_COMPANION_BROKER_IDLE_MS);
  return Number.isInteger(value) && value > 0 && value <= 2147483647 ? value : DEFAULT_BROKER_IDLE_MS;
}

export function createBrokerSessionDir(prefix = "cxc-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function connectToEndpoint(endpoint) {
  const target = parseBrokerEndpoint(endpoint);
  return net.createConnection({ path: target.path });
}

export async function waitForBrokerEndpoint(endpoint, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ready = await new Promise((resolve) => {
      const socket = connectToEndpoint(endpoint);
      socket.on("connect", () => {
        socket.end();
      });
      socket.on("close", (hadError) => resolve(!hadError));
      socket.on("error", () => resolve(false));
    });
    if (ready) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

export async function sendBrokerShutdown(endpoint) {
  let socket;
  try {
    socket = connectToEndpoint(endpoint);
  } catch {
    return false;
  }

  return new Promise((resolve) => {
    let buffer = "";
    const finish = (accepted) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(accepted);
    };
    const timer = setTimeout(() => finish(false), 1000);
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ id: 1, method: "broker/shutdown", params: {} })}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      try {
        const response = JSON.parse(buffer.slice(0, newline));
        finish(response?.id === 1 && !response.error && Object.hasOwn(response, "result"));
      } catch {
        finish(false);
      }
    });
    socket.on("error", () => finish(false));
    socket.on("close", () => finish(false));
  });
}

export function spawnBrokerProcess({ scriptPath, cwd, endpoint, pidFile, logFile, env = process.env }) {
  const logFd = fs.openSync(logFile, "a");
  const child = spawn(process.execPath, [scriptPath, "serve", "--endpoint", endpoint, "--cwd", cwd, "--pid-file", pidFile], {
    cwd,
    env: codexChildEnv(env),
    detached: true,
    stdio: ["ignore", logFd, logFd]
  });
  child.unref();
  fs.closeSync(logFd);
  return child;
}

function resolveBrokerStateFile(cwd) {
  return path.join(resolveStateDir(cwd), BROKER_STATE_FILE);
}

export function loadBrokerSession(cwd) {
  const stateFile = resolveBrokerStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return null;
  }
}

export function saveBrokerSession(cwd, session) {
  const stateDir = resolveStateDir(cwd);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(resolveBrokerStateFile(cwd), `${JSON.stringify(session, null, 2)}\n`, "utf8");
}

export function clearBrokerSession(cwd) {
  fs.rmSync(resolveBrokerStateFile(cwd), { force: true });
}

async function isBrokerEndpointReady(endpoint) {
  if (!endpoint) {
    return false;
  }
  try {
    return await waitForBrokerEndpoint(endpoint, 150);
  } catch {
    return false;
  }
}

export async function ensureBrokerSession(cwd, options = {}) {
  const env = options.env ?? process.env;
  const { path: codexPath, version: codexVersion } = resolveCodexBinary({ env });
  const existing = loadBrokerSession(cwd);
  if (existing && (await isBrokerEndpointReady(existing.endpoint))) {
    if (existing.codexPath === codexPath && existing.codexVersion === codexVersion) {
      return existing;
    }
    // The incoming job is already recorded as running before it opens a connection.
    const hasRunningJob = listJobs(cwd).some(
      (job) => (!options.startingJobId || job.id !== options.startingJobId) && isRunningBrokerJob(job)
    );
    if (hasRunningJob) {
      return existing;
    }

    // Use the broker's private endpoint so a stale PID cannot stop an unrelated process.
    if (!(await sendBrokerShutdown(existing.endpoint))) return existing;
    const deadline = Date.now() + 2000;
    while (await isBrokerEndpointReady(existing.endpoint)) {
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  if (existing) {
    teardownBrokerSession({
      endpoint: existing.endpoint,
      pidFile: existing.pidFile,
      logFile: existing.logFile,
      sessionDir: existing.sessionDir
    });
    if (loadBrokerSession(cwd)?.endpoint === existing.endpoint) clearBrokerSession(cwd);
  }

  const sessionDir = createBrokerSessionDir();
  const endpointFactory = options.createBrokerEndpoint ?? createBrokerEndpoint;
  const endpoint = endpointFactory(sessionDir, options.platform);
  const pidFile = path.join(sessionDir, "broker.pid");
  const logFile = path.join(sessionDir, "broker.log");
  const scriptPath =
    options.scriptPath ??
    fileURLToPath(new URL("../app-server-broker.mjs", import.meta.url));

  const child = spawnBrokerProcess({
    scriptPath,
    cwd,
    endpoint,
    pidFile,
    logFile,
    env: { ...env, CODEX_COMPANION_CODEX_BIN: codexPath }
  });

  const ready = await waitForBrokerEndpoint(endpoint, options.timeoutMs ?? 2000);
  if (!ready) {
    // Only signal the child spawned by this call, never a persisted PID.
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        (options.killProcess ?? terminateProcessTree)(child.pid);
      } catch {
        // The child may already have exited.
      }
    }
    teardownBrokerSession({ endpoint, pidFile, logFile, sessionDir });
    return null;
  }

  const session = {
    endpoint,
    pidFile,
    logFile,
    sessionDir,
    pid: child.pid ?? null,
    codexPath,
    codexVersion
  };
  saveBrokerSession(cwd, session);
  return session;
}

export function teardownBrokerSession({ endpoint = null, pidFile, logFile, sessionDir = null }) {
  if (pidFile) fs.rmSync(pidFile, { force: true });
  if (logFile) fs.rmSync(logFile, { force: true });

  if (endpoint) {
    try {
      const target = parseBrokerEndpoint(endpoint);
      if (target.kind === "unix" && fs.existsSync(target.path)) {
        fs.unlinkSync(target.path);
      }
    } catch {
      // Ignore malformed or already-removed broker endpoints during teardown.
    }
  }

  const resolvedSessionDir = sessionDir ?? (pidFile ? path.dirname(pidFile) : logFile ? path.dirname(logFile) : null);
  if (resolvedSessionDir && fs.existsSync(resolvedSessionDir)) {
    try {
      fs.rmdirSync(resolvedSessionDir);
    } catch {
      // Ignore non-empty or missing directories.
    }
  }
}
