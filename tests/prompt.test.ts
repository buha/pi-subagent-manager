import assert from "node:assert/strict";
import test from "node:test";
import { delegationGuidance, subagentPrompt } from "../src/orch/prompt.ts";
import { DEFAULT_MANAGER_SETTINGS } from "../src/prefs/settings.ts";

test("off produces no subagent system prompt", () => {
  assert.equal(subagentPrompt({ ...DEFAULT_MANAGER_SETTINGS, subagentMode: "off" }), undefined);
});

for (const subagentMode of ["opportunistic", "orchestration"] as const) {
  test(`${subagentMode} produces a subagent system prompt`, () => {
    const prompt = subagentPrompt({ ...DEFAULT_MANAGER_SETTINGS, subagentMode });
    assert.equal(typeof prompt, "string");
    assert.ok(prompt!.trim().length > 0);
  });
}

test("root delegation guidance reflects the depth limit", () => {
  assert.match(
    subagentPrompt({ ...DEFAULT_MANAGER_SETTINGS, maxLevels: 3 })!,
    /may spawn subagents of your own if useful/,
  );
  assert.match(
    subagentPrompt({ ...DEFAULT_MANAGER_SETTINGS, maxLevels: 1 })!,
    /cannot spawn any more subagents/,
  );
});

test("child delegation guidance never promises spawning without the spawn tools", () => {
  assert.match(delegationGuidance(true), /may spawn subagents of your own if useful/);
  assert.match(delegationGuidance(true, false), /tools do not include agent_spawn/);
  assert.doesNotMatch(delegationGuidance(true, false), /may spawn/);
  assert.match(delegationGuidance(false, false), /cannot spawn any more subagents/);
});
