import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function readSignInMode({ env = process.env } = {}) {
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || os.homedir();
  const authPath = path.join(env.CODEX_HOME || path.join(home, ".codex"), "auth.json");
  try {
    const mode = JSON.parse(fs.readFileSync(authPath, "utf8"))?.auth_mode;
    return typeof mode === "string" && mode ? mode : "unreadable";
  } catch (error) {
    return error.code === "ENOENT" ? "missing" : "unreadable";
  }
}

export function assertSubscriptionSignIn(options) {
  if (readSignInMode(options) !== "chatgpt") {
    throw new Error("Codex must be signed in with ChatGPT. Run `codex login` yourself and choose ChatGPT sign-in.");
  }
}
