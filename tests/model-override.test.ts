import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { ThreadManager } from "../src/orch/manager.ts";
import { agentTools, DEFAULT_AGENT_TYPE } from "../src/orch/tools.ts";
import {
  isLocalModel,
  loadModelAliases,
  ModelMatchError,
  parseThinkingLevel,
  resolveModelQuery,
  type ModelCandidate,
} from "../src/prefs/model-match.ts";
import type {
  AgentDriver,
  AgentType,
  DriverOptions,
  ThreadSettingsOverride,
} from "../src/types.ts";

const models: ModelCandidate[] = [
  {
    provider: "local-8001",
    id: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
    baseUrl: "http://127.0.0.1:8001/v1",
    reasoning: true,
  },
  { provider: "opencode-go", id: "qwen4-max", baseUrl: "https://opencode.ai/v1", reasoning: true },
  { provider: "opencode-go", id: "qwen3.8-flash", baseUrl: "https://opencode.ai/v1" },
  { provider: "anthropic", id: "claude-opus-5", name: "Claude Opus 5", reasoning: true },
  { provider: "anthropic", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true },
  { provider: "lan", id: "gemma-4-31b", baseUrl: "http://192.168.1.20:8002" },
];

test("model queries resolve exact identities, ids and display names", () => {
  assert.equal(resolveModelQuery("opencode-go/qwen4-max", models), "opencode-go/qwen4-max");
  assert.equal(resolveModelQuery("QWEN4-MAX", models), "opencode-go/qwen4-max");
  assert.equal(resolveModelQuery("claude opus 5", models), "anthropic/claude-opus-5");
  assert.equal(resolveModelQuery("opus", models), "anthropic/claude-opus-5");
});

test("loose phrases match words across provider, id, endpoint and the local tag", () => {
  assert.equal(
    resolveModelQuery("local qwen4", models),
    "local-8001/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
  );
  assert.equal(
    resolveModelQuery("qwen4 35b", models),
    "local-8001/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
  );
  assert.equal(
    resolveModelQuery("8001", models),
    "local-8001/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
  );
  assert.equal(resolveModelQuery("gemma 4", models), "lan/gemma-4-31b");
  assert.equal(resolveModelQuery("gemma4 agent", models), "lan/gemma-4-31b");
  assert.equal(resolveModelQuery("qwen3.8", models), "opencode-go/qwen3.8-flash");
  assert.ok(isLocalModel(models[0]!));
  assert.ok(isLocalModel(models[5]!));
  assert.ok(!isLocalModel(models[1]!));
});

test("ambiguous phrases fail with the candidates unless scope or the root model breaks the tie", () => {
  assert.throws(
    () => resolveModelQuery("qwen4", models),
    (error: unknown) => {
      assert.ok(error instanceof ModelMatchError);
      assert.deepEqual(error.candidates, [
        "local-8001/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
        "opencode-go/qwen4-max",
      ]);
      assert.match(error.message, /ambiguous[\s\S]*local 127\.0\.0\.1:8001/);
      return true;
    },
  );
  assert.equal(
    resolveModelQuery("qwen4", models, {
      scoped: ["local-8001/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M", "anthropic/claude-opus-5"],
    }),
    "local-8001/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
  );
  assert.equal(
    resolveModelQuery("claude", models, { current: "anthropic/claude-sonnet-5-5" }),
    "anthropic/claude-sonnet-5-5",
  );
  assert.throws(() => resolveModelQuery("llama", models), /No available model matches/);
  assert.throws(() => resolveModelQuery("qwen5 35b", models), /Closest: local-8001/);
});

test("aliases map phrases to queries that may themselves be loose", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "psm-alias-"));
  try {
    await writeFile(
      path.join(dir, "model-aliases.json"),
      JSON.stringify({ Qwen4: "local qwen4", big: "opencode-go/qwen4-max" }),
    );
    const { aliases, diagnostics } = loadModelAliases([dir, path.join(dir, "missing")]);
    assert.deepEqual(diagnostics, []);
    assert.equal(
      resolveModelQuery("qwen4", models, { aliases }),
      "local-8001/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
    );
    assert.equal(resolveModelQuery("big", models, { aliases }), "opencode-go/qwen4-max");
    await writeFile(path.join(dir, "model-aliases.json"), "[1]");
    assert.match(loadModelAliases([dir]).diagnostics[0]!, /JSON object/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("thinking levels accept loose effort words", () => {
  assert.equal(parseThinkingLevel("Medium"), "medium");
  assert.equal(parseThinkingLevel("med"), "medium");
  assert.equal(parseThinkingLevel("extra high"), "xhigh");
  assert.equal(parseThinkingLevel("none"), "off");
  assert.equal(parseThinkingLevel("max"), "max");
  assert.throws(() => parseThinkingLevel("turbo"), /Unknown thinking level/);
});

const user = (text: string): AgentMessage => ({
  role: "user",
  content: text,
  timestamp: Date.now(),
});
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function fixture(withConfigure = true) {
  const drivers = new Map<
    string,
    { options: DriverOptions; finish: () => void; configured: ThreadSettingsOverride[] }
  >();
  const manager = new ThreadManager({
    rootSnapshot: () => [user("root")],
    getType: (name): AgentType => ({
      name,
      description: "t",
      systemPrompt: "p",
      models: ["a/one", "a/two"],
      thinkingLevel: "low",
    }),
    toolsFor: () => [],
    createDriver: async (options) => {
      let finish = () => {};
      const data = { options, finish: () => finish(), configured: [] as ThreadSettingsOverride[] };
      drivers.set(options.path, data);
      const driver: AgentDriver = {
        prompt: () => new Promise<void>((resolve) => (finish = resolve)),
        steer: async () => {},
        snapshot: () => [],
        output: () => "done",
        abort: async () => finish(),
        dispose: () => {},
        sendUpdate: () => {},
      };
      if (withConfigure)
        driver.configure = async (settings) => {
          if (settings.model === "x/fail") throw new Error("cannot switch");
          data.configured.push(settings);
        };
      return driver;
    },
  });
  return { manager, drivers };
}

test("spawn pins model and thinking on the thread's frozen definition only", async () => {
  const { manager, drivers } = fixture();
  try {
    await manager.spawn("/root", {
      path: "/root/a",
      type: "worker",
      task: "t",
      wait: false,
      model: "b/pinned",
      thinkingLevel: "high",
    });
    await manager.spawn("/root", { path: "/root/b", type: "worker", task: "t", wait: false });
    await tick();
    const pinned = drivers.get("/root/a")!.options.type;
    assert.deepEqual(pinned.models, ["b/pinned"]);
    assert.equal(pinned.pinnedModel, true);
    assert.equal(pinned.thinkingLevel, "high");
    assert.equal(pinned.pinnedThinking, true);
    const plain = drivers.get("/root/b")!.options.type;
    assert.deepEqual(plain.models, ["a/one", "a/two"]);
    assert.equal(plain.pinnedModel, undefined);
    await assert.rejects(
      manager.spawn("/root", {
        path: "/root/c",
        type: "worker",
        task: "t",
        model: "not an identity",
      }),
      /exact provider\/model-id/,
    );
  } finally {
    await manager.shutdown();
  }
});

test("configure updates the live driver in place and rolls back a rejected switch", async () => {
  const { manager, drivers } = fixture();
  try {
    await manager.spawn("/root", { path: "/root/a", type: "worker", task: "t", wait: false });
    await tick();
    const data = drivers.get("/root/a")!;
    await manager.configure("/root", "/root/a", { thinkingLevel: "xhigh" });
    assert.deepEqual(data.configured, [{ thinkingLevel: "xhigh" }]);
    assert.equal(data.options.type.thinkingLevel, "xhigh");
    assert.equal(data.options.type.pinnedThinking, true);
    await assert.rejects(
      manager.configure("/root", "/root/a", { model: "x/fail" }),
      /cannot switch/,
    );
    assert.deepEqual(data.options.type.models, ["a/one", "a/two"]);
    assert.equal(data.options.type.pinnedModel, undefined);
    await assert.rejects(manager.configure("/root", "/root/a", {}), /Provide model, thinking/);
    await assert.rejects(manager.configure("/root", "/root", { thinkingLevel: "low" }), /\/root/);
  } finally {
    await manager.shutdown();
  }
});

test("configure without a live configure hook records the choice for the next resume", async () => {
  const { manager } = fixture(false);
  try {
    await manager.spawn("/root", { path: "/root/a", type: "worker", task: "t", wait: false });
    await tick();
    const view = await manager.configure("/root", "/root/a", {
      model: "b/next",
      thinkingLevel: "max",
    });
    assert.equal(view.model, "b/next");
    assert.equal(view.thinkingLevel, "max");
  } finally {
    await manager.shutdown();
  }
});

test("agent_spawn resolves loose model and effort words, and treats an unknown type as a model", async () => {
  const calls: any[] = [];
  const service = {
    spawn: async (args: any) => {
      calls.push(args);
      return { path: args.path, state: "running" } as any;
    },
    configure: async (p: string, settings: any) => {
      calls.push({ configure: p, ...settings });
      return { path: p } as any;
    },
  };
  const tools = agentTools(
    () => ({ scope: () => service }) as any,
    "/root",
    () => [{ name: "coder", description: "c", systemPrompt: "p" }],
    () => ({ model: "x/y", thinkingLevel: "low" }),
    {
      list: () =>
        models.map((m) => ({
          model: `${m.provider}/${m.id}`,
          local: isLocalModel(m),
          scoped: false,
          current: false,
        })),
      resolve: (query) => resolveModelQuery(query, models),
    },
  );
  const run = (name: string, params: unknown) =>
    tools
      .find((tool) => tool.name === name)!
      .execute("id", params as never, undefined, undefined, {} as never);
  await run("agent_spawn", {
    path: "a",
    task: "t",
    model: "local qwen4",
    thinking: "med",
    wait: false,
  });
  assert.deepEqual(calls.at(-1), {
    path: "a",
    task: "t",
    wait: false,
    type: DEFAULT_AGENT_TYPE,
    model: "local-8001/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
    thinkingLevel: "medium",
  });
  await run("agent_spawn", { path: "b", task: "t", type: "gemma4" });
  assert.equal(calls.at(-1).type, DEFAULT_AGENT_TYPE);
  assert.equal(calls.at(-1).model, "lan/gemma-4-31b");
  await run("agent_spawn", { path: "c", task: "t", type: "coder" });
  assert.equal(calls.at(-1).type, "coder");
  assert.equal(calls.at(-1).model, undefined);
  await assert.rejects(run("agent_spawn", { path: "d", task: "t", model: "qwen4" }), /ambiguous/);
  await run("agent_configure", { path: "a", thinking: "extra high" });
  assert.deepEqual(calls.at(-1), { configure: "a", thinkingLevel: "xhigh" });
  const listed = await run("agent_models", { query: "local" });
  assert.match(
    (listed.content[0] as { text: string }).text,
    /local-8001\/unsloth[\s\S]*lan\/gemma/,
  );
  assert.doesNotMatch((listed.content[0] as { text: string }).text, /opencode-go/);
});
