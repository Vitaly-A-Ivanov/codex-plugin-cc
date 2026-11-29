import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { codexChildEnv, compareCodexVersions, resolveCodexBinary } from "../plugins/codex/scripts/lib/codex-binary.mjs";
import { installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, testEnv } from "./helpers.mjs";

function fakeBinary(t, version) {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, "x y");
  fs.mkdirSync(binDir);
  installFakeCodex(binDir, "review-ok", { version });
  return path.join(binDir, process.platform === "win32" ? "codex.cmd" : "codex");
}

test("compares Codex versions by semver precedence", () => {
  assert.equal(compareCodexVersions("0.171.0-alpha.13.2", "0.170.0"), 1);
  assert.equal(compareCodexVersions("0.164.0", "0.170.0"), -1);
  assert.equal(compareCodexVersions("0.170.0", "0.170.0-beta.1"), 1);
});

test("chooses the newest candidate and skips one whose version command fails", (t) => {
  const fakeA_0_164 = fakeBinary(t, "0.164.0");
  const fakeB_0_170 = fakeBinary(t, "0.170.0");
  const failing = fakeBinary(t, null);
  const env = { ...testEnv(), CODEX_COMPANION_CODEX_BIN: undefined };

  assert.equal(resolveCodexBinary({ env, candidates: [fakeA_0_164, fakeB_0_170] }).path, fakeB_0_170);
  assert.equal(resolveCodexBinary({ env, candidates: [failing, fakeB_0_170, fakeA_0_164] }).path, fakeB_0_170);
});

test("uses a pinned Codex in a folder with a space even when a newer candidate exists", (t) => {
  const pin = fakeBinary(t, "0.164.0");
  const newer = fakeBinary(t, "0.170.0");
  const chosen = resolveCodexBinary({
    env: { ...testEnv(), CODEX_COMPANION_CODEX_BIN: pin },
    candidates: [newer]
  });

  assert.equal(chosen.path, pin);
  assert.equal(chosen.source, "pin");
});

test("removes all three key variables from the Codex child environment", () => {
  assert.deepEqual(codexChildEnv({
    OPENAI_API_KEY: "x",
    CODEX_API_KEY: "y",
    CODEX_ACCESS_TOKEN: "z",
    PATH: "p"
  }), { PATH: "p" });
});
