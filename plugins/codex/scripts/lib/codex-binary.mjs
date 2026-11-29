import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const APP_BINARY = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const CODEX_KEY_VARIABLES = new Set(["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"]);
const probedVersions = new Map();

function compare(a, b) {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

export function compareCodexVersions(a, b) {
  const left = VERSION_PATTERN.exec(a);
  const right = VERSION_PATTERN.exec(b);
  if (!left || !right) {
    throw new Error("Invalid Codex version.");
  }

  for (let index = 1; index <= 3; index += 1) {
    const order = compare(BigInt(left[index]), BigInt(right[index]));
    if (order) {
      return order;
    }
  }

  if (!left[4] || !right[4]) {
    return compare(Boolean(right[4]), Boolean(left[4]));
  }
  const leftPrerelease = left[4].split(".");
  const rightPrerelease = right[4].split(".");
  const sharedLength = Math.min(leftPrerelease.length, rightPrerelease.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const leftId = leftPrerelease[index];
    const rightId = rightPrerelease[index];
    const leftNumeric = /^\d+$/.test(leftId);
    const rightNumeric = /^\d+$/.test(rightId);
    if (leftNumeric !== rightNumeric) {
      return leftNumeric ? -1 : 1;
    }
    const order = leftNumeric ? compare(BigInt(leftId), BigInt(rightId)) : compare(leftId, rightId);
    if (order) {
      return order;
    }
  }
  return compare(leftPrerelease.length, rightPrerelease.length);
}

export function codexChildEnv(env = process.env) {
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) {
    if (CODEX_KEY_VARIABLES.has(process.platform === "win32" ? key.toUpperCase() : key)) {
      delete childEnv[key];
    }
  }
  return childEnv;
}

export function codexInvocation(binary) {
  // Windows npm installs can expose Codex through a batch wrapper.
  const shell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binary);
  return { command: shell ? `"${binary}"` : binary, shell };
}

function pathBinary(env) {
  const searchPath = process.platform === "win32"
    ? env[Object.keys(env).find((key) => key.toUpperCase() === "PATH")]
    : env.PATH;
  const names = process.platform === "win32" ? ["codex.exe", "codex.cmd", "codex.bat"] : ["codex"];
  for (const directory of searchPath?.split(path.delimiter) ?? []) {
    for (const name of names) {
      const binary = path.resolve(directory, name);
      try {
        fs.accessSync(binary, fs.constants.X_OK);
        if (fs.statSync(binary).isFile()) {
          return binary;
        }
      } catch {
        // Keep searching PATH.
      }
    }
  }
  return null;
}

function probeVersion(binary, env) {
  const cacheKey = JSON.stringify([binary, env.PATH ?? env.Path ?? null]);
  if (!probedVersions.has(cacheKey)) {
    const { command, shell } = codexInvocation(binary);
    const result = spawnSync(command, ["--version"], {
      env,
      shell,
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true
    });
    const version = result.status === 0 ? /codex-cli\s+(\S+)/.exec(result.stdout)?.[1] : null;
    probedVersions.set(cacheKey, version && VERSION_PATTERN.test(version) ? version : null);
  }
  return probedVersions.get(cacheKey);
}

/**
 * @param {{ env?: NodeJS.ProcessEnv, candidates?: string[] }} [options]
 * @returns {{ path: string, version: string, source: "pin" | "app" | "local" | "path" }}
 */
export function resolveCodexBinary({ env = process.env, candidates } = {}) {
  const childEnv = codexChildEnv(env);
  const pin = env.CODEX_COMPANION_CODEX_BIN;
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || os.homedir();
  const localBinary = path.join(home, ".local", "bin", "codex");
  const paths = pin ? [pin] : candidates ?? [APP_BINARY, localBinary, pathBinary(env)];

  let chosen = null;
  for (const candidate of paths) {
    if (!candidate) {
      continue;
    }
    const binary = path.resolve(candidate);
    const version = probeVersion(binary, childEnv);
    if (version && (!chosen || compareCodexVersions(version, chosen.version) > 0)) {
      const source = pin ? "pin" : binary === APP_BINARY ? "app" : binary === localBinary ? "local" : "path";
      chosen = { path: binary, version, source };
    }
  }
  if (!chosen) {
    throw new Error(pin
      ? "Codex was not found at the path set by CODEX_COMPANION_CODEX_BIN, or its version could not be read."
      : "Codex was not found in the ChatGPT app, ~/.local/bin, or on PATH.");
  }
  return chosen;
}
