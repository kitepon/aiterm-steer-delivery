import test from "node:test";
import assert from "node:assert/strict";
import { testPlan } from "../scripts/test.mjs";

const gate = "/x/testgate.mjs";
const env = { TESTGATE_BIN: gate, TESTGATE_LOG: "/keep/log", PATH: "p" };
const present = () => true;

test("既定はtestgateのorigin/main差分実行で、outer envを変えない", () => {
  const before = JSON.stringify(env);
  const plan = testPlan([], env, present, "node");
  assert.deepEqual(plan.args, [gate, "run", "--base", "origin/main", "--", "node", "--test", "test/*.test.mjs"]);
  assert.equal(plan.env.TESTGATE_LOG, "/keep/log");
  assert.equal(JSON.stringify(env), before);
  assert.equal(testPlan([], { ...env, TESTGATE_BASE: "origin/dev" }, present, "node").args[3], "origin/dev");
});

test("--full、TESTGATE_FULL=1、testgate不在はquote付きglobの全件", () => {
  for (const plan of [testPlan(["--full"], env, present, "node"), testPlan([], { ...env, TESTGATE_FULL: "1" }, present, "node"), testPlan([], env, () => false, "node")]) {
    assert.deepEqual(plan.args, ["--test", "test/*.test.mjs"]);
    assert.equal(plan.env.TESTGATE_LOG, "/keep/log");
  }
});
