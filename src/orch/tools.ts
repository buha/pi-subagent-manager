import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ThreadManager } from "./manager.ts";
import { ModelPreferenceError } from "../prefs/models.ts";
import { parseThinkingLevel, type ModelListing } from "../prefs/model-match.ts";
import type {
  AgentType,
  ResolvedAgentSettings,
  ThreadSettingsOverride,
  ThreadView,
} from "../types.ts";

/** Type used when agent_spawn omits one: inherits everything, restricts nothing. */
export const DEFAULT_AGENT_TYPE = "general";

/** Built-in fallback for DEFAULT_AGENT_TYPE when no user/project/bundled type has that name. */
export function defaultAgentType(): AgentType {
  return {
    name: DEFAULT_AGENT_TYPE,
    description:
      "General-purpose agent with the parent's tools. Use when no specialised type fits, or with an explicit model/thinking.",
    systemPrompt:
      "You are a general-purpose subagent. Do the assigned task with the tools you have, then return a concise final answer with what you did, what you found and anything left open.",
  };
}

export function withDefaultType(types: AgentType[]): AgentType[] {
  return types.some((type) => type.name === DEFAULT_AGENT_TYPE)
    ? types
    : [...types, defaultAgentType()];
}

export interface ModelLookup {
  list(): ModelListing[];
  /** Loose phrase to exact provider/model-id; throws with candidates when ambiguous. */
  resolve(query: string): string;
}

const modelParam = Type.Optional(
  Type.String({
    minLength: 1,
    description:
      'Model for this agent. Exact provider/model-id, or a loose phrase the user said ("qwen4", "local qwen", "opus", "8001"). Resolved against available models; an ambiguous phrase fails with the candidates so you can pick or ask. Omit to use the type\'s/parent\'s model.',
  }),
);
const thinkingParam = Type.Optional(
  Type.String({
    minLength: 1,
    description:
      "Thinking/effort level: off, minimal, low, medium, high, xhigh or max (loose forms like med, extra high are accepted). Clamped to what the model supports. Omit to use the type's/parent's level.",
  }),
);

function settingsOverride(
  params: { model?: string; thinking?: string },
  models: ModelLookup | undefined,
): ThreadSettingsOverride {
  const override: ThreadSettingsOverride = {};
  if (params.model !== undefined) {
    if (!models) throw new Error("Model selection is unavailable in this context");
    override.model = models.resolve(params.model);
  }
  if (params.thinking !== undefined) override.thinkingLevel = parseThinkingLevel(params.thinking);
  return override;
}

const path = Type.String({ description: "Absolute agent path, or name relative to the caller" });
const text = Type.String({ minLength: 1 });
function compact(thread: ThreadView): ThreadView & { outputTruncated?: boolean } {
  if (thread.output && thread.output.length > 16000)
    return { ...thread, output: thread.output.slice(0, 16000), outputTruncated: true };
  return thread;
}
function result(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    details: value,
  };
}

/** All threads see the same verbs, with caller identity bound by closure, never model input. */
export function agentTools(
  getManager: () => ThreadManager,
  caller: string,
  getTypes: () => AgentType[],
  resolveSettings: (type: AgentType) => ResolvedAgentSettings,
  models?: ModelLookup,
): ToolDefinition[] {
  const threads = () => getManager().scope(caller);
  const make = (
    name: string,
    description: string,
    parameters: any,
    execute: (params: any, signal?: AbortSignal) => Promise<any> | any,
  ): ToolDefinition => ({
    name,
    label: name,
    description,
    parameters,
    execute: async (_id, params, signal) => execute(params, signal),
  });
  return [
    make(
      "agent_types",
      "List agent names, descriptions, resolved models and thinking levels for new children of this caller. Reflects current configuration; call before choosing a type. Other parent paths may inherit different settings.",
      Type.Object({}),
      () => {
        const entries = getTypes().map((type) => {
          const { name, description } = type;
          try {
            return { name, description, ...resolveSettings(type) };
          } catch (error) {
            return {
              name,
              description,
              error:
                error instanceof ModelPreferenceError
                  ? error.summary
                  : error instanceof Error
                    ? error.message
                    : String(error),
            };
          }
        });
        return {
          content: [
            {
              type: "text" as const,
              text:
                entries
                  .map((entry) =>
                    "error" in entry
                      ? `${entry.name} (unavailable): ${entry.description}\n  ${entry.error}`
                      : `${entry.name} (${entry.model}, thinking: ${entry.thinkingLevel}): ${entry.description}`,
                  )
                  .join("\n") || "No agent types available.",
            },
          ],
          details: entries,
        };
      },
    ),
    make(
      "agent_spawn",
      'Spawn a named child. type is optional (default "general": inherits model, thinking and tools). Pass model and/or thinking to choose them per agent, e.g. the user asking for "a qwen4 agent on medium effort" is {model:"qwen4", thinking:"medium"}. The lexical parent, NOT the caller, supplies a context snapshot. /root is the main thread; independent roots have no inherited context. Foreground waits by default; wait:false runs detached: when it completes, fails or is stopped, you receive a message event that wakes you, so do not poll. Optional timeoutMs (30000–300000; none if unset): if the child is still running after that many ms you receive an event with its status, elapsed time, tokens and recent output (the child is NOT stopped; you decide whether to wait, steer, stop it or re-arm with agent_steer timeoutMs). For parallel work, spawn every independent sibling with wait:false before calling agent_wait; child agents with delegation tools should do the same. Existing paths are retained and can be resumed with agent_steer. Use agent_types to discover current types.',
      Type.Object({
        path: Type.String({
          description:
            "Task-based kebab-case path, not the agent type (e.g. /root/controller-security-research), or a task name relative to the caller",
        }),
        type: Type.Optional(
          Type.String({ minLength: 1, description: `Agent type; default ${DEFAULT_AGENT_TYPE}` }),
        ),
        task: text,
        model: modelParam,
        thinking: thinkingParam,
        wait: Type.Optional(Type.Boolean()),
        timeoutMs: Type.Optional(
          Type.Integer({
            minimum: 30000,
            maximum: 300000,
            description:
              "Optional report-only timeout, 30000–300000 ms (30s–5min). If the child is still running after this many ms, a status event is sent to you; the child keeps running.",
          }),
        ),
      }),
      async (params, signal) => {
        const { model: _model, thinking: _thinking, ...rest } = params;
        // "launch a qwen4 agent": a type that names no type but resolves as a model is a model.
        if (
          params.type !== undefined &&
          params.model === undefined &&
          models &&
          !withDefaultType(getTypes()).some((type) => type.name === params.type)
        ) {
          let asModel: string | undefined;
          try {
            asModel = models.resolve(params.type);
          } catch {
            asModel = undefined;
          }
          if (asModel) {
            params = { ...params, type: DEFAULT_AGENT_TYPE, model: asModel };
            rest.type = DEFAULT_AGENT_TYPE;
          }
        }
        return result(
          compact(
            await threads().spawn(
              {
                ...rest,
                type: params.type ?? DEFAULT_AGENT_TYPE,
                ...settingsOverride(params, models),
              },
              signal,
            ),
          ),
        );
      },
    ),
    make(
      "agent_models",
      "List models a child can use: provider/model-id, display name, local endpoint (host:port), reasoning support, and whether it is in /scoped-models or the root's current model. Optional query filters with the same loose matching agent_spawn uses for model.",
      Type.Object({ query: Type.Optional(Type.String({ minLength: 1 })) }),
      (params) => {
        if (!models) throw new Error("Model listing is unavailable in this context");
        let entries = models.list();
        if (params.query) {
          const words: string[] = params.query.toLowerCase().split(/\s+/).filter(Boolean);
          const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "");
          entries = entries.filter((entry) => {
            const text = [
              entry.model,
              entry.name ?? "",
              entry.endpoint ?? "",
              entry.local ? "local" : "",
            ]
              .join(" ")
              .toLowerCase();
            return words.every(
              (word) => text.includes(word) || squash(text).includes(squash(word)),
            );
          });
        }
        const line = (entry: ModelListing) =>
          [
            entry.model,
            entry.name ? `"${entry.name}"` : "",
            entry.local ? `local ${entry.endpoint ?? ""}`.trim() : "",
            entry.reasoning ? "thinking" : "",
            entry.scoped ? "scoped" : "",
            entry.current ? "current" : "",
          ]
            .filter(Boolean)
            .join("  ");
        return {
          content: [
            { type: "text" as const, text: entries.map(line).join("\n") || "No matching models." },
          ],
          details: entries,
        };
      },
    ),
    make(
      "agent_configure",
      "Change a descendant's model and/or thinking level. A running agent switches from its next model request; an idle one uses the new settings when resumed with agent_steer. Same loose model phrases as agent_spawn.",
      Type.Object({ path, model: modelParam, thinking: thinkingParam }),
      async (params) => {
        const service = threads();
        if (!service.configure) throw new Error("agent_configure is unavailable in this context");
        if (params.model === undefined && params.thinking === undefined)
          throw new Error("Provide model, thinking, or both");
        return result(
          compact(await service.configure(params.path, settingsOverride(params, models))),
        );
      },
    ),
    make(
      "agent_wait",
      "Wait for a descendant to complete, fail, stop or pause. Paused means no final answer handback. Cancellation/timeouts do not stop the child; poll status or wait again.",
      Type.Object({
        path,
        timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 3600000 })),
      }),
      async (params, signal) =>
        result(compact(await threads().wait(params.path, params.timeoutMs, signal))),
    ),
    make(
      "agent_steer",
      'Send input to a descendant and/or re-arm its report-only timeout. With message: working threads receive queued steering; completed, stopped and paused threads resume the SAME session with its previous context. With timeoutMs (30000–300000): the timeout fires that many ms from now, replacing any pending timer. To extend a running background agent\'s reporting timer without sending input, call agent_steer({path: "/root/task", timeoutMs: 120000}) and omit message entirely. This resets the timer to 120000 ms from now, not an addition to the old deadline. timeoutMs WITHOUT message only re-arms the timeout of a running child (error if not running) and does not steer, interrupt or resume it; with both, steer and re-arm. At least one is required. Returns immediately; use agent_wait for the result.',
      Type.Object({
        path,
        message: Type.Optional(
          Type.String({
            minLength: 1,
            description: "Input to send or resume with. Omit entirely for a timer-only re-arm.",
          }),
        ),
        timeoutMs: Type.Optional(
          Type.Integer({
            minimum: 30000,
            maximum: 300000,
            description:
              "Reset the report-only timer to this many ms from now, replacing any pending timer. With no message, only re-arms a running agent; does not send input, interrupt or resume it.",
          }),
        ),
      }),
      async (params) =>
        result(compact(await threads().steer(params.path, params.message, params.timeoutMs))),
    ),
    make(
      "agent_status",
      "Read a thread's status, including bounded child extension diagnostics, or list visible descendants. Root can inspect all trees. Completion retains the session; pause retains it without final answer handback.",
      Type.Object({ path: Type.Optional(path) }),
      (params) =>
        result(params.path ? compact(threads().get(params.path)) : threads().list().map(compact)),
    ),
    make(
      "agent_update",
      "Child-only: send progress to the parent without ending this task. Delivery is recorded and displayed but does not interrupt or automatically restart the parent model.",
      Type.Object({ message: Type.String({ minLength: 1, maxLength: 8000 }) }),
      (params) => result(compact(threads().update(params.message))),
    ),
    make(
      "agent_pause",
      "Child-only: stop at this turn boundary WITHOUT returning a final answer. Keep the SAME session for user/parent input via agent_steer. To finish and hand back an answer instead, simply return your final assistant answer. Both states can be resumed. Set wakeParent:true to request a turn on your immediate parent after settlement, even while siblings work. A busy parent receives a safe follow-up; an already-settled parent is never auto-resumed.",
      Type.Object({ reason: text, wakeParent: Type.Optional(Type.Boolean()) }),
      (params) => ({
        ...result({
          path: caller,
          pauseRequested: true,
          status: threads().pause(params.reason, params.wakeParent).status,
        }),
        terminate: true,
      }),
    ),
    make(
      "agent_stop",
      "Stop a descendant and its working children. Session history is retained; resume with agent_steer. This is cooperative cancellation, not sandbox process termination. Set wakeParent:true to request a turn on the addressed thread's immediate parent when that active thread settles; descendants do not inherit it. Busy parents receive a safe follow-up; an already-settled parent is never auto-resumed.",
      Type.Object({ path, wakeParent: Type.Optional(Type.Boolean()) }),
      async (params) => result(compact(await threads().stop(params.path, params.wakeParent))),
    ),
    make(
      "agent_output",
      "Read completed thread output in character pages. Paused threads deliberately have no final answer handback. All sessions can be viewed by the user with /agents tree; select a thread and press Enter to inspect it.",
      Type.Object({
        path,
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 16000 })),
      }),
      (params) => {
        const output = threads().output(params.path),
          offset = params.offset ?? 0,
          limit = params.limit ?? 8000;
        return result({
          path: threads().get(params.path).path,
          text: output.slice(offset, offset + limit),
          totalCharacters: output.length,
          nextOffset: offset + limit < output.length ? offset + limit : null,
        });
      },
    ),
  ];
}
