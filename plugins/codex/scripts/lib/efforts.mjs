import os from "node:os";
import path from "node:path";

import { readJsonFile } from "./fs.mjs";

/**
 * @param {{ env?: NodeJS.ProcessEnv, model?: string | null }} [options]
 * @returns {string[] | null}
 */
export function listSupportedEfforts({ env = process.env, model = null } = {}) {
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || os.homedir();
  const cachePath = path.join(env.CODEX_HOME || path.join(home, ".codex"), "models_cache.json");
  try {
    const { models } = readJsonFile(cachePath);
    if (!Array.isArray(models)) {
      return null;
    }

    const efforts = new Set();
    for (const entry of models) {
      if ((model !== null && entry?.slug !== model) || !Array.isArray(entry?.supported_reasoning_levels)) {
        continue;
      }
      for (const level of entry.supported_reasoning_levels) {
        if (typeof level?.effort === "string" && level.effort) {
          efforts.add(level.effort);
        }
      }
    }
    return efforts.size ? [...efforts] : null;
  } catch {
    return null;
  }
}
