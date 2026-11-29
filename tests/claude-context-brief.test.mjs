import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const modulePath = "../plugins/codex/scripts/lib/claude-context-brief.mjs";
const user = (content) => ({ type: "user", message: { content } });
const summary = (text) => ({ ...user(text), isCompactSummary: true });
const boundary = { type: "system", subtype: "compact_boundary", isMeta: true };

async function fixture(t, entries) {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const projects = path.join(home, ".claude", "projects");
  fs.mkdirSync(projects, { recursive: true });
  const source = path.join(projects, "session.jsonl");
  fs.writeFileSync(source, entries.map(JSON.stringify).join("\n") + "\n{\"partial\":");
  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  process.env.HOME = process.env.USERPROFILE = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
  });
  const { buildClaudeContextBrief } = await import(modulePath);
  return { home, source, build: (mode, options) => buildClaudeContextBrief(home, { mode, source, ...options }) };
}

test("modes use the latest compact summary and its boundary", async (t) => {
  const { build } = await fixture(t, [
    user("old question"), boundary, summary("old compact"), user("middle question"),
    boundary, user("before latest summary"), summary("latest compact"), user("new question")
  ]);
  assert.match(build("auto"), /latest compact[\s\S]+new question/);
  assert.doesNotMatch(build("auto"), /old compact|old question|middle question|before latest summary/);
  assert.match(build("summary"), /latest compact/);
  assert.doesNotMatch(build("summary"), /question/);
  assert.match(build("recent"), /old question[\s\S]+new question/);
  assert.doesNotMatch(build("recent"), /compact/);
  assert.match(build("full", { recentTurns: 1 }), /old question[\s\S]+new question/);
  assert.equal(build("none", { source: "/absent.jsonl" }), null);
  assert.throws(() => build("bogus"), /Unsupported session context mode/);
});

test("auto without a usable summary keeps recent conversation and filters transcript noise", async (t) => {
  const { build } = await fixture(t, [
    user("useful question"), boundary,
    { ...summary("sidechain summary"), isSidechain: true },
    { ...user("sidechain text"), isSidechain: true },
    { ...user("meta text"), isMeta: true },
    user([{ type: "tool_result", content: "tool response" }]),
    { type: "assistant", message: { content: [
      { type: "thinking", thinking: "internal thinking" },
      { type: "tool_use", name: "tool call" },
      { type: "text", text: "useful answer <system-reminder>hidden\nnoise</system-reminder> preserved" }
    ] } }
  ]);
  const brief = build("auto");
  assert.match(brief, /useful question[\s\S]+useful answer +preserved/);
  assert.doesNotMatch(brief, /sidechain|meta text|tool response|internal thinking|tool call|hidden|noise/);
});

test("turn and character caps omit the oldest turns and count omissions", async (t) => {
  const { build } = await fixture(t, Array.from({ length: 32 }, (_, i) => user(`Turn ${i}: ${"x".repeat(150)}`)));
  assert.match(build("recent"), /2 earlier turns omitted/);
  assert.match(build("recent", { recentTurns: 2 }), /30 earlier turns omitted/);
  for (const mode of ["recent", "full"]) {
    const brief = build(mode, { maxChars: 420 });
    assert.ok(brief.length <= 420);
    assert.match(brief, /31 earlier turns omitted/);
    assert.match(brief, /Turn 31:/);
    assert.doesNotMatch(brief, /Turn 30:/);
  }
  assert.throws(() => build("auto", { maxChars: 0 }), /--session-max-chars/);
});

test("brief rejects transcripts outside Claude projects, including symlink escapes", async (t) => {
  const { home, source, build } = await fixture(t, [user("valid")]);
  const outside = path.join(home, "outside.jsonl");
  fs.writeFileSync(outside, JSON.stringify(user("outside")));
  const link = path.join(path.dirname(source), "link.jsonl");
  fs.symlinkSync(outside, link);
  for (const candidate of [outside, link]) {
    assert.throws(() => build("auto", { source: candidate }), /only from/);
  }
});

test("brief redacts secrets in both summary and turns and preserves ordinary text", async (t) => {
  const secrets = [
    "sk-proj-fixture-openai-12345", "sk-ant-api03-fixture-anthropic-56789",
    "ghp_FixtureGithub12345", "github_pat_FixtureGithub67890", "AKIAABCDEFGHIJKLMNOP",
    "xoxb-fixture-slack-12345", "xapp-fixture-slack-12345",
    "Authorization: Bearer fixture.bearer-token+123=",
    "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-key-body\n-----END OPENSSH PRIVATE KEY-----",
    'api_key="fixture quoted value"', "SLACK_TOKEN=fixture-token", "client_secret='fixture secret value'",
    '"dbPassword": "fixture \\"escaped\\" value"', '"awsCredential": "fixture-credential"'
  ];
  const { build } = await fixture(t, [
    summary(secrets.slice(0, 6).join("\n")), user(secrets.slice(6).join("\n")),
    user('Keep this text verbatim. name=value and "mode": "debug"')
  ]);
  const brief = build("auto");
  assert.match(brief, /secrets were redacted/i);
  assert.equal(brief.match(/\[redacted\]/g)?.length, secrets.length);
  assert.doesNotMatch(brief, /fixture|PRIVATE KEY|AKIAABCDEFGHIJKLMNOP/i);
  assert.match(brief, /Keep this text verbatim\. name=value and "mode": "debug"/);
});

test("brief lists the branch and uncommitted filenames without diff contents", async (t) => {
  const { home, build } = await fixture(t, [user("background conversation")]);
  initGitRepo(home);
  fs.writeFileSync(path.join(home, ".gitignore"), ".claude/\n");
  fs.writeFileSync(path.join(home, "tracked.txt"), "before\n");
  run("git", ["add", ".gitignore", "tracked.txt"], { cwd: home });
  assert.equal(run("git", ["commit", "-m", "initial"], { cwd: home }).status, 0);
  fs.writeFileSync(path.join(home, "tracked.txt"), "diff contents\n");
  fs.writeFileSync(path.join(home, "untracked.txt"), "untracked contents\n");
  const brief = build("auto");
  assert.match(brief, /Branch: main/);
  assert.match(brief, /tracked\.txt[\s\S]+untracked\.txt/);
  assert.doesNotMatch(brief, /diff contents|untracked contents/);
});
