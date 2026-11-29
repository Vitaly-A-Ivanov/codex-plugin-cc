import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { assertSubscriptionSignIn, readSignInMode } from "../plugins/codex/scripts/lib/signin.mjs";
import { makeTempDir } from "./helpers.mjs";

const tokenMarker = "fixture-marker";

function signInOptions(t, authContents) {
  const codexHome = makeTempDir();
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }));
  if (authContents !== undefined) {
    fs.writeFileSync(path.join(codexHome, "auth.json"), authContents);
  }
  return { env: { CODEX_HOME: codexHome } };
}

test("accepts ChatGPT sign-in based on auth_mode", (t) => {
  const options = signInOptions(t, JSON.stringify({ auth_mode: "chatgpt" }));

  assert.equal(readSignInMode(options), "chatgpt");
  assert.doesNotThrow(() => assertSubscriptionSignIn(options));
});

for (const [mode, contents] of [
  ["apikey", JSON.stringify({ auth_mode: "apikey", tokens: { access_token: tokenMarker } })],
  ["missing", undefined],
  ["unreadable", '{"auth_mode":"chatgpt",']
]) {
  test(`refuses Codex sign-in with mode ${mode}`, (t) => {
    const options = signInOptions(t, contents);

    assert.equal(readSignInMode(options), mode);
    assert.throws(() => assertSubscriptionSignIn(options), (error) => {
      assert.match(error.message, /must be signed in with ChatGPT/);
      assert.match(error.message, /codex login/);
      assert.equal(error.message.includes(tokenMarker), false);
      return true;
    });
  });
}
