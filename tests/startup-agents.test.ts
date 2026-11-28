import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { agentStartupList } from "../src/ui/ui.ts";
import type { AgentType } from "../src/types.ts";

const theme = {
  fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
} as unknown as Theme;
const agents: AgentType[] = [
  { name: "coder", description: "", systemPrompt: "", color: "success", icon: "\ue001" },
  { name: "reviewer", description: "", systemPrompt: "", color: "invalid", icon: "bad" },
];

test("startup agents use foreground colors and honor the icon setting", () => {
  assert.equal(
    agentStartupList(agents, theme, true),
    "<warning>[Agents]</warning>\n  <success>\ue001 coder</success>, <accent>reviewer</accent>",
  );
  assert.equal(
    agentStartupList(agents, theme, false),
    "<warning>[Agents]</warning>\n  <success>coder</success>, <accent>reviewer</accent>",
  );
  assert.equal(agentStartupList([], theme, false), "<warning>[Agents]</warning>\n  (none)");
});
