import {
  isLocalModel,
  loadModelAliases,
  modelEndpoint,
  resolveModelQuery,
  type ModelListing,
} from "../prefs/model-match.ts";
import path from "node:path";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai/compat";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath } from "node:fs/promises";
import {
  createAgentSession,
  createEventBus,
  createExtensionRuntime,
  ExtensionRunner,
  ModelRegistry,
  createSyntheticSourceInfo,
  createCodemodeExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  BOOTSTRAP_MESSAGE,
  buildBootstrapMessage,
  buildQueuedUserMessage,
  buildUpdateDetails,
  DurableMailbox,
} from "./mailbox.ts";
import { selectTools } from "../prefs/config.ts";
import { TranscriptChannel } from "./transcript.ts";
import { delegationGuidance } from "./prompt.ts";
import { discoverSubagentExtensions, selectSubagentExtensions } from "./extensions.ts";
import type { InheritedToolSource } from "./inherited-tools.ts";
import { inheritedContextEntries } from "./context-entries.ts";
import { HISTORY_ENTRY, readHistory } from "./history.ts";
import type {
  ModelSelectionMode,
  SubagentExtensionSelection,
  ToolFilteringMode,
} from "../prefs/settings.ts";
import { modelIdentity, getModelPreferences, selectPreferredModel } from "../prefs/models.ts";
import {
  THINKING_LEVELS,
  type AgentType,
  type ResolvedAgentSettings,
  type DriverFactory,
  type DriverOptions,
  type ThinkingLevel,
} from "../types.ts";

import {
  DIAGNOSTIC_CHANNEL,
  DIAGNOSTIC_PROBE_CHANNEL,
  respondDiagnosticCapability,
  diagnosticSink,
  diagnosticText,
} from "./diagnostics.ts";

const BUILTINS = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
/** Persisted before transcript messages so older-leaf restores still carry ownership. */
const THREAD_OWNERSHIP_TYPE = "pi-subagent:thread:v1";
/** Branch-local monotonic model preference floor. It is never copied to another driver. */
const MODEL_FAILOVER_FLOOR_TYPE = "pi-subagent:model-failover-floor:v1";
const SESSION_FILE_ERROR =
  "Subagent sessionFile must be a JSONL file inside this root's session directory";
type ScopedModel = ExtensionContext["scopedModels"][number];
interface ThreadOwnership {
  rootId: string;
  threadPath: string;
}

function parseModelIdentity(identity: string): { provider: string; id: string } {
  const slash = identity.indexOf("/");
  return { provider: identity.slice(0, slash), id: identity.slice(slash + 1) };
}

function scopedModelsKey(scopedModels: readonly ScopedModel[]): string {
  return scopedModels
    .map(({ model, thinkingLevel }) => `${modelIdentity(model)}\0${thinkingLevel ?? ""}`)
    .join("\n");
}

const NON_ROUTABLE_PROVIDER_FAILURE =
  /\b(?:context (?:length|window)|context_length_exceeded|maximum context|too many tokens|token limit|prompt too long|input (?:is )?too long|invalid_request(?:_error)?|content (?:filter|policy)|content_policy_violation|moderation|safety|policy(?: violation|_violation)|invalid[ _]tool(?:[ _]schema)?|tool[ _](?:schema|arguments?))\b/i;
const PROVIDER_FAILURE_CODE =
  /\b(?:model_not_found|model_unavailable|invalid_api_key|authentication_error|unauthorized|rate_limit(?:_exceeded)?|insufficient_quota|quota_exceeded|service_unavailable|provider_overloaded)\b/i;

const asHttpStatus = (value: unknown): number | undefined => {
  const status =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d{3}$/.test(value)
        ? Number(value)
        : Number.NaN;
  return Number.isInteger(status) && status >= 400 && status < 600 ? status : undefined;
};

function structuredProviderStatus(message: AssistantMessage): number | undefined {
  const carrier = message as AssistantMessage & {
    status?: unknown;
    statusCode?: unknown;
    error?: { status?: unknown; statusCode?: unknown };
  };
  return (
    asHttpStatus(carrier.status) ??
    asHttpStatus(carrier.statusCode) ??
    asHttpStatus(carrier.error?.status) ??
    asHttpStatus(carrier.error?.statusCode)
  );
}

function providerEnvelopeStatus(text: string): number | undefined {
  const anchored =
    text.match(/^\s*([45]\d{2})(?:\s*:\s*|\s+(?!ms\b|seconds?\b))/i) ??
    text.match(/^\s*OpenAI\s+(?:API\s+)?error\s*\(([45]\d{2})\)\s*:/i) ??
    text.match(/^\s*Anthropic\s+([45]\d{2})\s*(?::|\{)/i);
  if (anchored) return asHttpStatus(anchored[1]);

  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || !("error" in parsed)) return undefined;
    const error = (parsed as { error?: unknown }).error;
    if (!error || typeof error !== "object") return undefined;
    const carrier = error as { status?: unknown; statusCode?: unknown; code?: unknown };
    // Google-style normalized JSON uses error.code for the HTTP status.
    return (
      asHttpStatus(carrier.status) ?? asHttpStatus(carrier.statusCode) ?? asHttpStatus(carrier.code)
    );
  } catch {
    return undefined;
  }
}

/** Retry only genuine provider/client HTTP failures emitted before generation starts. */
export function isRoutableProviderFailure(message: AssistantMessage, status?: number): boolean {
  if (message.stopReason !== "error" || !message.errorMessage) return false;
  const text = message.errorMessage;
  // Request, context, tool and policy defects belong to this request, regardless of an
  // HTTP status (some providers report them as 5xx). Never move those requests elsewhere.
  if (NON_ROUTABLE_PROVIDER_FAILURE.test(text)) return false;
  const httpStatus =
    asHttpStatus(status) ?? structuredProviderStatus(message) ?? providerEnvelopeStatus(text);
  if (httpStatus !== undefined) return true;
  return PROVIDER_FAILURE_CODE.test(text);
}

function streamRuntimeError(model: Model<any>, error: unknown): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    provider: model.provider,
    model: model.id,
    api: model.api,
    stopReason: "error",
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function isJsonlWithin(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return (
    !!relative &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative) &&
    file.endsWith(".jsonl")
  );
}

async function tryRealpath(target: string): Promise<string | undefined> {
  try {
    return await realpath(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

function ownershipFromTranscript(content: string): ThreadOwnership | undefined {
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const entry = parsed as { type?: unknown; customType?: unknown; data?: unknown };
    if (entry.type !== "custom" || entry.customType !== THREAD_OWNERSHIP_TYPE) continue;
    const data = entry.data;
    if (!data || typeof data !== "object") return undefined;
    const { rootId, threadPath } = data as { rootId?: unknown; threadPath?: unknown };
    if (typeof rootId !== "string" || typeof threadPath !== "string") return undefined;
    return { rootId, threadPath };
  }
  return undefined;
}

/** Orchestrator file for /root and independent roots; nested parents supply their own file. */
function resolveParentSession(
  options: DriverOptions,
  rootSessionFile: string | undefined,
): string | undefined {
  if (options.parentSessionFile) return options.parentSessionFile;
  if (!options.parentPath || options.parentPath === "/root") return rootSessionFile;
  return undefined;
}

async function assertAcceptedSessionFile(
  sessionFile: string,
  sessionDir: string,
  legacyDir: string,
  rootId: string,
  threadPath: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const sharedDir = await realpath(sessionDir);
  signal.throwIfAborted();
  const file = await tryRealpath(sessionFile);
  signal.throwIfAborted();
  const legacyDirReal = await tryRealpath(legacyDir);
  signal.throwIfAborted();
  // Legacy root-scoped transcripts stay valid, including files nested under that directory.
  if (file && legacyDirReal && isJsonlWithin(legacyDirReal, file)) return;
  if (!file || path.dirname(file) !== sharedDir || !file.endsWith(".jsonl")) {
    throw new Error(SESSION_FILE_ERROR);
  }
  const ownership = ownershipFromTranscript(await readFile(file, { encoding: "utf8", signal }));
  signal.throwIfAborted();
  if (!ownership || ownership.rootId !== rootId || ownership.threadPath !== threadPath) {
    throw new Error(
      "Subagent sessionFile ownership metadata does not match this rootId and thread path",
    );
  }
}

const SNIPPET_KEYS = [
  "command",
  "path",
  "file_path",
  "filePath",
  "pattern",
  "query",
  "url",
  "description",
];
/** Short single-line argument hint for housekeeping summaries; never shown verbatim as status. */
export function toolArgumentSnippet(args: unknown): string | undefined {
  if (args === null || args === undefined) return undefined;
  let text: string | undefined;
  if (typeof args === "string") text = args;
  else if (typeof args === "object") {
    const record = args as Record<string, unknown>;
    const key = SNIPPET_KEYS.find((name) => typeof record[name] === "string");
    if (key) text = String(record[key]);
    else {
      try {
        text = JSON.stringify(args);
      } catch {
        return undefined;
      }
    }
  }
  const clean = text
    ?.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean ? clean.slice(0, 160) : undefined;
}

/** Isolated SDK sessions; configured extension reload is experimental and opt-in. */
export function createDriverFactory(
  getRootContext: () => ExtensionContext,
  getModelSelection: () => ModelSelectionMode = () => "pick-first-scoped",
  getToolFiltering: () => ToolFilteringMode = () => "allowed",
  getInheritedTools: () => InheritedToolSource = () => ({ tools: [], activeNames: [] }),
  getSubagentExtensions: () => SubagentExtensionSelection = () => false,
  getRootShellSettings: () => { shellCommandPrefix?: string; shellPath?: string } = () => ({}),
): DriverFactory & {
  resolveAgentSettings(type: AgentType, parentPath: string): ResolvedAgentSettings;
  listModels(): ModelListing[];
  resolveModel(query: string): string;
} {
  // Keep resolved settings even after disposal: descendants inherit settings, not the caller's history.
  const resolved = new Map<string, { provider: string; id: string; thinking: ThinkingLevel }>();
  const normalizeScopedModels = (
    scopedModels: ExtensionContext["scopedModels"] | null | undefined,
  ): readonly ScopedModel[] => scopedModels ?? [];
  const availableModelCandidates = () =>
    getRootContext()
      .modelRegistry.getAvailable()
      .map((model) => ({ model }));
  const availableScopedModels = (scopedModels: readonly ScopedModel[]) => {
    const available = new Set(availableModelCandidates().map(({ model }) => modelIdentity(model)));
    return scopedModels.filter(({ model }) => available.has(modelIdentity(model)));
  };
  // Pi represents an unrestricted scope with an empty array.
  const selectTypeModelPreference = (
    type: AgentType,
    scopedModels: readonly ScopedModel[],
    filtering: boolean,
    preferenceFloor?: string,
    includeFloor = true,
  ) => {
    const restricted = filtering && scopedModels.length > 0;
    return selectPreferredModel(
      type,
      restricted ? availableScopedModels(scopedModels) : availableModelCandidates(),
      restricted,
      preferenceFloor,
      includeFloor,
    );
  };
  // Discovery and new/restored drivers share model selection and thinking inheritance.
  const resolveInitialSettings = (
    type: AgentType,
    parentPath?: string | null,
    restored?: ReturnType<SessionManager["buildSessionContext"]>,
    preferenceFloor?: string,
  ) => {
    const ctx = getRootContext();
    const parent = parentPath
      ? resolved.get(`${ctx.sessionManager.getSessionId()}:${parentPath}`)
      : undefined;
    const mode = getModelSelection();
    const preferences =
      mode === "use-current" && !type.pinnedModel ? undefined : getModelPreferences(type);
    let provider = parent?.provider ?? ctx.model?.provider;
    let id = parent?.id ?? ctx.model?.id;
    if (mode === "use-current" && !type.pinnedModel) {
      provider = ctx.model?.provider;
      id = ctx.model?.id;
    } else if (preferences !== undefined) {
      const filtering = mode === "pick-first-scoped" && !type.pinnedModel;
      ({ provider, id } = parseModelIdentity(
        selectTypeModelPreference(
          type,
          normalizeScopedModels(ctx.scopedModels),
          filtering,
          preferenceFloor,
        )!,
      ));
    } else if (restored?.model) {
      provider = restored.model.provider;
      id = restored.model.modelId;
    }
    const savedThinking =
      restored && THINKING_LEVELS.includes(restored.thinkingLevel as ThinkingLevel)
        ? (restored.thinkingLevel as ThinkingLevel)
        : undefined;
    const thinkingLevel =
      (type.pinnedThinking ? type.thinkingLevel : undefined) ??
      savedThinking ??
      type.thinkingLevel ??
      parent?.thinking ??
      ctx.thinkingLevel ??
      "off";
    return { provider, id, thinkingLevel };
  };
  const resolveAgentSettings = (type: AgentType, parentPath: string): ResolvedAgentSettings => {
    const ctx = getRootContext();
    const { provider, id, thinkingLevel } = resolveInitialSettings(type, parentPath);
    const model =
      normalizeScopedModels(ctx.scopedModels).find(
        ({ model }) => model.provider === provider && model.id === id,
      )?.model ?? (provider && id ? ctx.modelRegistry.find(provider, id) : undefined);
    if (!model)
      throw new Error(
        `Subagent model ${provider ?? "(unset)"}/${id ?? "(unset)"} is unavailable; select a physical model in the root or agent type`,
      );
    if (model.api === "pi-virtual")
      throw new Error(
        `Virtual model ${provider}/${id} cannot be reproduced through the public registry API. Set this agent type's model to a physical provider/model-id.`,
      );
    return { model: modelIdentity(model), thinkingLevel: clampThinkingLevel(model, thinkingLevel) };
  };
  const createDriver: DriverFactory = async (options) => {
    options.signal.throwIfAborted();
    const ctx = getRootContext();
    // Tool policy is a startup snapshot; retained live sessions keep their selected set.
    const toolFiltering = getToolFiltering();
    const extensionSelection = getSubagentExtensions();
    const rootId = ctx.sessionManager.getSessionId();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(rootId))
      throw new Error("Unsafe root session id for subagent storage");
    const agentDir = getAgentDir();
    const sessionDir = ctx.sessionManager.getSessionDir();
    const legacyDir = path.join(agentDir, "subagents", rootId);
    options.signal.throwIfAborted();
    await mkdir(sessionDir, { recursive: true });
    options.signal.throwIfAborted();
    let sessionManager: SessionManager;
    if (options.sessionFile) {
      await assertAcceptedSessionFile(
        options.sessionFile,
        sessionDir,
        legacyDir,
        rootId,
        options.path,
        options.signal,
      );
      // Open the caller path, not its realpath, so retained sessionFile identity is stable.
      sessionManager = SessionManager.open(path.resolve(options.sessionFile), sessionDir, ctx.cwd);
      if (options.sessionLeafId !== undefined) {
        if (options.sessionLeafId === null) sessionManager.resetLeaf();
        else sessionManager.branch(options.sessionLeafId);
      }
    } else {
      const parentSession = resolveParentSession(options, ctx.sessionManager.getSessionFile());
      sessionManager = SessionManager.create(
        ctx.cwd,
        sessionDir,
        parentSession ? { parentSession } : undefined,
      );
      // Before transcript messages so an older restored leaf still has name and ownership as ancestors.
      sessionManager.appendSessionInfo(`${options.type.name} ${options.path}`);
      sessionManager.appendCustomEntry(THREAD_OWNERSHIP_TYPE, {
        rootId,
        threadPath: options.path,
        inheritedCount: options.inherited.length,
      });
      for (const message of options.inherited) {
        // Summary messages are projections, not appendable SDK session entries.
        if (message.role === "compactionSummary" || message.role === "branchSummary") {
          sessionManager.appendMessage({
            role: "user",
            content: message.summary,
            timestamp: message.timestamp,
          });
        } else if (message.role === "custom") {
          sessionManager.appendCustomMessageEntry(
            message.customType,
            message.content,
            message.display,
            message.details,
          );
        } else if (
          message.role === "user" ||
          message.role === "assistant" ||
          message.role === "toolResult" ||
          message.role === "bashExecution"
        ) {
          sessionManager.appendMessage(message);
        }
      }
      for (const entry of options.inheritedContextEntries ?? []) {
        sessionManager.appendCustomEntry(entry.customType, entry.data);
      }
    }
    const restored = options.sessionFile ? sessionManager.buildSessionContext() : undefined;
    const modelSelection = getModelSelection();
    // Use Current ignores definition preferences, including for restored/nested sessions.
    let modelPreferences =
      modelSelection === "use-current" && !options.type.pinnedModel
        ? undefined
        : getModelPreferences(options.type);
    let preferenceFloor: string | undefined;
    const floorEntry = [...sessionManager.getBranch()]
      .reverse()
      .find((entry) => entry.type === "custom" && entry.customType === MODEL_FAILOVER_FLOOR_TYPE);
    if (floorEntry?.type === "custom") {
      const floor = (floorEntry.data as { model?: unknown } | undefined)?.model;
      if (typeof floor !== "string")
        throw new Error(
          `Subagent ${JSON.stringify(options.path)} has invalid persisted model failover metadata; start a new session.`,
        );
      preferenceFloor = floor;
      // A pinned model supersedes any failover chain recorded before the pin.
      if (options.type.pinnedModel && !modelPreferences?.includes(floor))
        preferenceFloor = undefined;
      else if (modelPreferences === undefined || !modelPreferences.includes(floor)) {
        throw new Error(
          `Subagent ${JSON.stringify(options.path)} has persisted model failover floor ${JSON.stringify(floor)}, but the current models configuration cannot resolve it. Restore the previous models configuration or start a new session.`,
        );
      }
    }
    const filteringEnabled = () =>
      getModelSelection() === "pick-first-scoped" && !options.type.pinnedModel;
    const selectModelPreference = (
      scopedModels: readonly ScopedModel[],
      filtering = filteringEnabled(),
      floor = preferenceFloor,
      includeFloor = true,
    ) => selectTypeModelPreference(options.type, scopedModels, filtering, floor, includeFloor);
    const initialScopedModels = normalizeScopedModels(ctx.scopedModels);
    const { provider, id, thinkingLevel } = resolveInitialSettings(
      options.type,
      options.parentPath,
      restored,
      preferenceFloor,
    );
    options.signal.throwIfAborted();
    const runtime = await ModelRuntime.create({
      authPath: path.join(agentDir, "auth.json"),
      modelsPath: path.join(agentDir, "models.json"),
      modelsStorePath: path.join(agentDir, "models-store.json"),
      allowModelNetwork: false,
      signal: options.signal,
    });
    options.signal.throwIfAborted();
    for (const providerId of ctx.modelRegistry.getRegisteredProviderIds()) {
      const native = ctx.modelRegistry.getRegisteredNativeProvider(providerId);
      const config = ctx.modelRegistry.getRegisteredProviderConfig(providerId);
      if (native) runtime.registerNativeProvider(native);
      if (config) runtime.registerProvider(providerId, config);
    }
    const mirrorRuntimeAuth = async (providerId: string) => {
      options.signal.throwIfAborted();
      if (ctx.modelRegistry.getProviderAuthStatus(providerId).source !== "runtime") return;
      const apiKey = await ctx.modelRegistry.getApiKeyForProvider(providerId);
      options.signal.throwIfAborted();
      if (apiKey !== undefined)
        await runtime.setRuntimeApiKey(providerId, apiKey, { signal: options.signal });
      options.signal.throwIfAborted();
    };
    const resolveRuntimeModel = async (
      providerId: string | undefined,
      modelId: string | undefined,
      scopedModels: readonly ScopedModel[],
    ) => {
      if (!providerId || !modelId)
        throw new Error(
          `Subagent model ${providerId ?? "(unset)"}/${modelId ?? "(unset)"} is unavailable; select a physical model in the root or agent type`,
        );
      await mirrorRuntimeAuth(providerId);
      const sourceModel =
        scopedModels.find(({ model }) => model.provider === providerId && model.id === modelId)
          ?.model ?? ctx.modelRegistry.find(providerId, modelId);
      if (sourceModel?.api === "pi-virtual") {
        throw new Error(
          `Virtual model ${providerId}/${modelId} cannot be reproduced through the public registry API. Set this agent type's model to a physical provider/model-id.`,
        );
      }
      const runtimeModel = runtime.getModel(providerId, modelId);
      if (!runtimeModel)
        throw new Error(
          `Subagent model ${providerId}/${modelId} is unavailable; select a physical model in the root or agent type`,
        );
      return runtimeModel;
    };
    const model = await resolveRuntimeModel(provider, id, initialScopedModels);
    const inherited = getInheritedTools();
    const localNames = new Set([...BUILTINS, ...options.tools.map((tool) => tool.name)]);
    const externalTools = inherited.tools.filter((tool) => !localNames.has(tool.name));
    const toolNames = selectTools(
      options.type.tools,
      [...localNames, ...externalTools.map((tool) => tool.name)],
      toolFiltering,
    );
    const allowed = new Set(toolNames);
    const rootActive = new Set(inherited.activeNames);
    // Preserve deferred/codemode exposure rather than flooding model declarations with MCP tools.
    const activeToolNames = toolNames.filter(
      (name) =>
        localNames.has(name) ||
        rootActive.has(name) ||
        (options.type.tools?.allow?.includes(name) && toolFiltering === "allowed"),
    );
    const projectTrusted = ctx.isProjectTrusted?.() ?? false;
    const { shellCommandPrefix, shellPath } = getRootShellSettings();
    const extensionPaths =
      extensionSelection === false ||
      (Array.isArray(extensionSelection) && !extensionSelection.length)
        ? []
        : selectSubagentExtensions(
            await discoverSubagentExtensions({ cwd: ctx.cwd, agentDir, projectTrusted }),
            extensionSelection,
          );
    const subagentExtensions = extensionPaths.length > 0;
    // Keep discovery settings OUT of this loader: reload() resolves packages with
    // auto-install enabled. An empty in-memory package/resource list ensures it
    // only loads the already-resolved files and cannot install missing packages.
    const settingsManager = SettingsManager.inMemory(
      { cacheWarming: "off", shellCommandPrefix, shellPath },
      { projectTrusted },
    );
    let parkQueue = () => {};
    const pauseBoundary = () => {
      if (!options.shouldPause()) return undefined;
      parkQueue();
      return { continue: false };
    };
    // A separate bus per driver: never share parent/other-child extension events.
    const childEvents = createEventBus();
    let diagnosticsClosed = false;
    let diagnosticsInitialized = false;
    // The startup signal belongs to one run; a stopped driver may be reused.
    const diagnosticsUnavailable = () =>
      diagnosticsClosed || (!diagnosticsInitialized && options.signal.aborted);
    if (subagentExtensions)
      childEvents.on(DIAGNOSTIC_PROBE_CHANNEL, (payload) => {
        try {
          if (diagnosticsUnavailable() || !payload || typeof payload !== "object") return;
          respondDiagnosticCapability(payload);
        } catch {
          /* Untrusted callbacks cannot escape into EventBus's stderr handler. */
        }
      });
    if (subagentExtensions)
      childEvents.on(
        DIAGNOSTIC_CHANNEL,
        diagnosticSink((diagnostic) => {
          if (diagnosticsUnavailable()) return;
          options.onEvent({ kind: "diagnostic", diagnostic });
          try {
            getRootContext().ui.notify(diagnosticText(options.path, diagnostic), diagnostic.level);
          } catch {
            // Agent-facing delivery remains available if the UI is absent/unavailable.
          }
        }),
      );
    const loader = new DefaultResourceLoader({
      eventBus: childEvents,
      cwd: ctx.cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      additionalExtensionPaths: extensionPaths,
      // Put bridges AFTER file extensions in the runner registry. First registration
      // wins there, including tools registered by file extensions on session_start
      // or later. SDK customTools would always override those child-local tools.
      extensionsOverride: subagentExtensions
        ? (base) => {
            const sourceInfo = createSyntheticSourceInfo("<subagent-inherited-tools>", {
              source: "sdk",
            });
            base.extensions.push({
              path: "<subagent-inherited-tools>",
              resolvedPath: "<subagent-inherited-tools>",
              sourceInfo,
              handlers: new Map(),
              tools: new Map(
                externalTools
                  .filter(
                    (tool) =>
                      allowed.has(tool.name) &&
                      tool.name !== "codemode" &&
                      tool.name !== "tool_search",
                  )
                  .map((definition) => [definition.name, { definition, sourceInfo }]),
              ),
              messageRenderers: new Map(),
              commands: new Map(),
              flags: new Map(),
              shortcuts: new Map(),
            });
            return base;
          }
        : undefined,
      noSkills: true,
      noPromptTemplates: true,
      noContextFiles: true,
      noThemes: true,
      systemPrompt: [
        options.type.systemPrompt,
        `Your thread path is ${options.path}.`,
        options.parentPath
          ? `Your lexical parent is ${options.parentPath}; inherited conversation comes only from that parent. Treat it as historical context, not your assignment; do not replay its tasks or actions. Your initial assignment is the task message after that history; follow subsequent instructions for your thread.`
          : "You are an independent root thread with no inherited history.",
        "When finished, give your final answer normally so it can be handed back. To retain unfinished work without a final answer, call agent_pause (if available), then stop; resume only when instructed.",
        delegationGuidance(
          options.canSpawnChildren !== false,
          allowed.has("agent_spawn") && allowed.has("agent_wait"),
        ),
        ...(options.canSpawnChildren !== false &&
        allowed.has("agent_spawn") &&
        allowed.has("agent_wait")
          ? [
              "Name child paths with concise task-based kebab-case slugs (e.g. /root/controller-security-research), independent of type.",
              "For independent parallel work, launch all siblings with agent_spawn wait:false before calling agent_wait. Children share the main conversation's depth and concurrency limits; waiting parents count as active. Do not delegate work beyond your assigned scope.",
            ]
          : []),
      ].join("\n\n"),
      appendSystemPromptOverride: () => [],
      extensionFactories: [
        // These orchestrators must see the CHILD loadout. Forwarding root codemode would
        // let scripts discover/call tools outside the child's allow/block policy.
        ...(allowed.has("codemode")
          ? [
              subagentExtensions
                ? { name: "child-codemode", factory: createCodemodeExtension(), replaceable: true }
                : createCodemodeExtension(),
            ]
          : []),
        ...(allowed.has("tool_search")
          ? [
              subagentExtensions
                ? {
                    name: "child-tool-search",
                    factory: createToolSearchExtension(),
                    replaceable: true,
                  }
                : createToolSearchExtension(),
            ]
          : []),
        (pi) => {
          pi.on("turn_end", pauseBoundary);
          pi.on("agent_before_settle", pauseBoundary);
          pi.on("tool_call", (event) =>
            allowed.has(event.toolName)
              ? undefined
              : { block: true, reason: "Tool is not allowed by this agent type" },
          );
        },
      ],
    });
    options.signal.throwIfAborted();
    try {
      await loader.reload();
    } catch (error) {
      diagnosticsClosed = true;
      childEvents.clear();
      throw error;
    }
    const loadedExtensions = loader.getExtensions();
    // Manager controls remain SDK custom tools so loaded extensions cannot replace
    // them. With reload disabled, preserve the existing SDK bridge behavior exactly.
    const customTools = [...options.tools, ...(subagentExtensions ? [] : externalTools)].filter(
      (tool) => allowed.has(tool.name) && tool.name !== "codemode" && tool.name !== "tool_search",
    );
    let session: Awaited<ReturnType<typeof createAgentSession>>["session"];
    try {
      ({ session } = await createAgentSession({
        cwd: ctx.cwd,
        agentDir,
        modelRuntime: runtime,
        model,
        thinkingLevel,
        scopedModels: [...initialScopedModels],
        settingsManager,
        resourceLoader: loader,
        sessionManager,
        // SDK `tools` is both a registry allowlist and an initial active list.
        // Register every permitted deferred tool, then narrow declarations after bind.
        tools: toolNames,
        customTools,
      }));
    } catch (error) {
      if (subagentExtensions) {
        // No session was returned, so normal disposal is unavailable. Give loaded
        // factories a shutdown-only runner with child-local metadata/persistence;
        // unavailable session actions remain throwing stubs, not root bridges.
        await (async () => {
          const runner = new ExtensionRunner(
            loadedExtensions.extensions,
            loadedExtensions.runtime,
            ctx.cwd,
            sessionManager,
            new ModelRegistry(runtime),
          );
          try {
            runner.bindCore(
              {
                ...createExtensionRuntime(),
                appendEntry: (customType, data) =>
                  sessionManager.appendCustomEntry(customType, data),
                getSessionName: () => sessionManager.getSessionName(),
                getSettings: () => settingsManager.getSettings(),
                getThinkingLevel: () => clampThinkingLevel(model, thinkingLevel),
              },
              {
                getModel: () => model,
                getScopedModels: () => initialScopedModels,
                isIdle: () => true,
                isProjectTrusted: () => projectTrusted,
                getSignal: () => undefined,
                abort: () => {},
                hasPendingMessages: () => false,
                shutdown: () => {},
                getContextUsage: () => undefined,
                compact: () => {},
                getSystemPrompt: () => loader.getSystemPrompt() ?? "",
              },
            );
            await runner.emit({ type: "session_shutdown", reason: "quit" });
          } finally {
            runner.invalidate();
          }
        })().catch(() => {
          // Best-effort cleanup must not hide the SDK's original startup failure.
        });
      }
      diagnosticsClosed = true;
      childEvents.clear();
      throw error;
    }
    const unsubscribeExtensionErrors = subagentExtensions
      ? session.extensionRunner.onError((error) =>
          options.onEvent({
            kind: "error",
            text: `Extension ${error.extensionPath} (${error.event}): ${error.error}`.slice(
              0,
              1000,
            ),
          }),
        )
      : () => {};
    let shutdownPromise: Promise<void> | undefined;
    const disposeSession = () => {
      if (!subagentExtensions) {
        diagnosticsClosed = true;
        childEvents.clear();
        session.dispose();
        return;
      }
      // SDK dispose invalidates contexts but does not emit session_shutdown. Await
      // handlers before invalidation so session-scoped resources can be released.
      return (shutdownPromise ??= (async () => {
        try {
          await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        } finally {
          unsubscribeExtensionErrors();
          diagnosticsClosed = true;
          childEvents.clear();
          session.dispose();
        }
      })());
    };
    let lastScopedModelsKey = "";
    const updateResolved = () => {
      const currentModel = session.model;
      if (!currentModel) throw new Error(`Subagent ${options.path} has no selected model`);
      resolved.set(`${rootId}:${options.path}`, {
        provider: currentModel.provider,
        id: currentModel.id,
        thinking: session.thinkingLevel,
      });
      options.onEvent({
        kind: "settings",
        model: modelIdentity(currentModel),
        thinkingLevel: session.thinkingLevel,
      });
    };
    const assertScopedRequestAuthorized = (
      currentIdentity: string | undefined,
      liveScopedModels: readonly ScopedModel[],
    ) => {
      if (modelPreferences === undefined) return;
      const preferredIdentity = selectModelPreference(liveScopedModels, filteringEnabled());
      if (!preferredIdentity) return;
      if (!currentIdentity) throw new Error(`Subagent ${options.path} has no selected model`);
      if (currentIdentity !== preferredIdentity) {
        throw new Error(
          `Agent type ${JSON.stringify(options.type.name)} scope changed or credentials changed for subagent ${JSON.stringify(options.path)}: current model is ${currentIdentity} but preferred is ${preferredIdentity}; resume agent to use ${preferredIdentity}.`,
        );
      }
    };
    const assertCurrentModelAuthorized = () => {
      const currentModel = session.model;
      assertScopedRequestAuthorized(
        currentModel ? modelIdentity(currentModel) : undefined,
        normalizeScopedModels(getRootContext().scopedModels),
      );
    };
    const enforceScopedModelPolicy = async () => {
      const liveScopedModels = normalizeScopedModels(getRootContext().scopedModels);
      const key = scopedModelsKey(liveScopedModels);
      if (key !== lastScopedModelsKey) {
        session.setScopedModels([...liveScopedModels]);
        lastScopedModelsKey = key;
      }
      if (!filteringEnabled() || modelPreferences === undefined) {
        updateResolved();
        return;
      }
      const preferredIdentity = selectModelPreference(liveScopedModels, true);
      if (!preferredIdentity) {
        updateResolved();
        return;
      }
      const currentModel = session.model;
      if (!currentModel || modelIdentity(currentModel) !== preferredIdentity) {
        const { provider: preferredProvider, id: preferredId } =
          parseModelIdentity(preferredIdentity);
        await session.setModel(
          await resolveRuntimeModel(preferredProvider, preferredId, liveScopedModels),
        );
      }
      updateResolved();
    };
    try {
      // Factories have already run: abort/load failures must use the same awaited
      // shutdown lifecycle as failures during extension binding, without emitting
      // session_start or starting a model turn.
      options.signal.throwIfAborted();
      if (subagentExtensions && loadedExtensions.errors.length) {
        throw new Error(
          `Subagent extension loading failed: ${loadedExtensions.errors
            .map(({ path, error }) => `${path}: ${error}`)
            .join("; ")}`,
        );
      }
      await enforceScopedModelPolicy();
      options.signal.throwIfAborted();
      await session.bindExtensions({ mode: "print" });
      session.setActiveToolsByName(activeToolNames);
      options.signal.throwIfAborted();
    } catch (error) {
      await disposeSession();
      throw error;
    }
    diagnosticsInitialized = true;
    const streamFunction = session.agent.streamFunction;
    const mailbox = new DurableMailbox(sessionManager);
    const emitCheckpoint = () =>
      options.onEvent({
        kind: "checkpoint",
        text: "",
        sessionFile: session.sessionFile,
        sessionLeafId: sessionManager.getLeafId(),
      });
    let persistedPreferenceFloor = floorEntry?.type === "custom" ? preferenceFloor : undefined;
    const commitPreferenceFloor = (identity: string, advance: boolean) => {
      if (modelPreferences === undefined || (preferenceFloor === undefined && !advance)) {
        updateResolved();
        return;
      }
      const oldIndex =
        preferenceFloor === undefined ? -1 : modelPreferences.indexOf(preferenceFloor);
      const nextIndex = modelPreferences.indexOf(identity);
      if (nextIndex < oldIndex)
        throw new Error(
          `Model failover for subagent ${JSON.stringify(options.path)} cannot move from ${preferenceFloor} back to ${identity}`,
        );
      preferenceFloor = identity;
      if (persistedPreferenceFloor !== identity) {
        sessionManager.appendCustomEntry(MODEL_FAILOVER_FLOOR_TYPE, { model: identity });
        persistedPreferenceFloor = identity;
        emitCheckpoint();
      }
      updateResolved();
    };
    const startModelAttempt = async (
      attemptModel: Model<any>,
      context: TranscriptContext,
      streamOptions: SimpleStreamOptions | undefined,
      failedIdentity?: string,
    ) => {
      await mirrorRuntimeAuth(attemptModel.provider);
      const identity = modelIdentity(attemptModel);
      const liveScopedModels = normalizeScopedModels(getRootContext().scopedModels);
      if (failedIdentity === undefined) {
        assertScopedRequestAuthorized(identity, liveScopedModels);
      } else {
        const expected = selectModelPreference(
          liveScopedModels,
          filteringEnabled(),
          failedIdentity,
          false,
        );
        if (expected !== identity)
          throw new Error(
            `Subagent ${JSON.stringify(options.path)} model scope or credentials changed before failover to ${identity}; expected ${expected}.`,
          );
      }
      streamOptions?.signal?.throwIfAborted();
      let responseStatus: number | undefined;
      const previousOnResponse = streamOptions?.onResponse;
      const attemptOptions = {
        ...streamOptions,
        onResponse: async (
          response: Parameters<NonNullable<SimpleStreamOptions["onResponse"]>>[0],
          model: Parameters<NonNullable<SimpleStreamOptions["onResponse"]>>[1],
        ) => {
          responseStatus = response.status;
          await previousOnResponse?.(response, model);
        },
      };
      const stream = await streamFunction(attemptModel, context, attemptOptions);
      commitPreferenceFloor(identity, failedIdentity !== undefined);
      return { stream, status: () => responseStatus };
    };
    const resolveReplacement = async (failedIdentity: string, signal?: AbortSignal) => {
      for (let attempts = 0; attempts < 20; attempts++) {
        signal?.throwIfAborted();
        const liveScopedModels = normalizeScopedModels(getRootContext().scopedModels);
        const identity = selectModelPreference(
          liveScopedModels,
          filteringEnabled(),
          failedIdentity,
          false,
        );
        if (!identity) return undefined;
        const { provider, id: replacementId } = parseModelIdentity(identity);
        const replacement = await resolveRuntimeModel(provider, replacementId, liveScopedModels);
        const validated = selectModelPreference(
          normalizeScopedModels(getRootContext().scopedModels),
          filteringEnabled(),
          failedIdentity,
          false,
        );
        if (validated !== identity) continue;
        await session.setModel(replacement);
        const beforeRouting = selectModelPreference(
          normalizeScopedModels(getRootContext().scopedModels),
          filteringEnabled(),
          failedIdentity,
          false,
        );
        if (beforeRouting === identity) return replacement;
      }
      throw new Error(
        `Subagent ${JSON.stringify(options.path)} model scope or credentials kept changing while selecting a failover; retry the turn.`,
      );
    };
    session.agent.streamFunction = async (requestModel, context, streamOptions) => {
      assertScopedRequestAuthorized(
        modelIdentity(requestModel),
        normalizeScopedModels(getRootContext().scopedModels),
      );
      if (modelPreferences === undefined)
        return streamFunction(requestModel, context, streamOptions);
      streamOptions?.signal?.throwIfAborted();
      const first = await startModelAttempt(requestModel, context, streamOptions);
      const outer = createAssistantMessageEventStream();
      let attemptModel = requestModel;
      void (async () => {
        let attempt = first;
        for (;;) {
          let retryEvent: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
          let firstEvent = true;
          for await (const event of attempt.stream) {
            if (
              firstEvent &&
              event.type === "error" &&
              isRoutableProviderFailure(event.error, attempt.status()) &&
              !streamOptions?.signal?.aborted
            ) {
              retryEvent = event;
              break;
            }
            firstEvent = false;
            outer.push(event);
          }
          if (!retryEvent) return;
          let replacement: Model<any> | undefined;
          try {
            replacement = await resolveReplacement(
              modelIdentity(attemptModel),
              streamOptions?.signal,
            );
          } catch (error) {
            if (streamOptions?.signal?.aborted) {
              outer.push(retryEvent);
              return;
            }
            outer.push(retryEvent);
            return;
          }
          if (!replacement) {
            outer.push(retryEvent);
            return;
          }
          streamOptions?.signal?.throwIfAborted();
          const failedIdentity = modelIdentity(attemptModel);
          attemptModel = replacement;
          attempt = await startModelAttempt(replacement, context, streamOptions, failedIdentity);
        }
      })().catch((error) => {
        const message = streamRuntimeError(attemptModel, error);
        outer.push({ type: "error", reason: "error", error: message });
      });
      return outer;
    };
    const restoreAppends = mailbox.wrapAppends(emitCheckpoint);
    const ensurePersistedSession = () => {
      if (session.sessionFile && existsSync(session.sessionFile)) return;
      sessionManager.appendMessage(buildBootstrapMessage());
      emit("activity", BOOTSTRAP_MESSAGE);
    };
    // agent_end is the low-level run drain, not necessarily SDK settlement: agent_end
    // handlers may enqueue work for a fresh core run. Close admission when the SDK publishes
    // that event after its extension handlers, and reopen on the next agent_start.
    let acceptingFollowUps = true;
    const continueAgent = session.agent.continue.bind(session.agent);
    session.agent.continue = async () => {
      acceptingFollowUps = true;
      await continueAgent();
    };
    const queueAccepted = async (kind: "steer" | "followUp", content: string) => {
      if (kind === "followUp" && !acceptingFollowUps) return false;
      assertCurrentModelAuthorized();
      ensurePersistedSession();
      const accepted = mailbox.accept(kind, content);
      emitCheckpoint();
      if (kind === "followUp") session.agent.followUp(buildQueuedUserMessage(accepted));
      else session.agent.steer(buildQueuedUserMessage(accepted));
      mailbox.markEnqueued(accepted.id);
      return true;
    };
    const resumePending = async () => {
      for (const accepted of mailbox.replayablePending()) {
        if (accepted.kind === "update") {
          await session.sendCustomMessage(
            {
              customType: "subagent-update",
              content: accepted.content,
              display: true,
              details: buildUpdateDetails(accepted),
            },
            { triggerTurn: false },
          );
          mailbox.markEnqueued(accepted.id);
          continue;
        }
        if (accepted.kind === "followUp") session.agent.followUp(buildQueuedUserMessage(accepted));
        else session.agent.steer(buildQueuedUserMessage(accepted));
        mailbox.markEnqueued(accepted.id);
      }
    };
    const clearPromptQueues = () => {
      session.clearQueue();
      mailbox.clearQueuedInputs();
    };
    // In 0.99.2 a boundary's continue:false only declines EXTRA continuation;
    // the public core hook is needed to stop automatic tool/steering continuation.
    parkQueue = clearPromptQueues;
    const finishTurn = session.agent.finishTurn;
    session.agent.finishTurn = async (turn, signal) => {
      const decision = await finishTurn?.(turn, signal);
      if (options.shouldPause()) {
        clearPromptQueues();
        return { action: "end" };
      }
      return decision || undefined;
    };
    updateResolved();
    let disposed = false;
    let running = false;
    let aborted = false;
    // Compaction can replace session.messages during a prompt, invalidating any saved index.
    const promptResult: { lastAssistant?: AssistantMessage } = {};
    const getLastAssistant = () => promptResult.lastAssistant;
    // Subscribe after inherited/restored history is loaded; only new assistant events are counted.
    let settledInput = 0;
    let settledOutput = 0;
    let settledCost: number | undefined;
    const countedUsage = new WeakSet<object>();
    let finalOutput = "";
    let abortPromise: Promise<void> | undefined;
    const emit = (kind: "activity" | "error", text: string, detail?: string) =>
      options.onEvent({ kind, text: text.slice(0, 1000), ...(detail ? { detail } : {}) });
    const assistantUsage = (message: AssistantMessage) => {
      const usage = message.usage;
      const input = usage.input + usage.cacheRead + usage.cacheWrite;
      const output = usage.output;
      if (!Number.isFinite(input) || !Number.isFinite(output)) return;
      const total = usage.cost?.total;
      const costUsd = Number.isFinite(total) && total >= 0 ? total : undefined;
      return {
        input,
        output,
        costUsd,
        reported: input + output + usage.totalTokens > 0 || (costUsd ?? 0) > 0,
      };
    };

    const ownership = sessionManager
      .getBranch()
      .find((entry) => entry.type === "custom" && entry.customType === THREAD_OWNERSHIP_TYPE);
    const inheritedMetadata =
      ownership?.type === "custom"
        ? (ownership.data as { inheritedCount?: unknown })?.inheritedCount
        : undefined;
    const inheritedCount =
      typeof inheritedMetadata === "number" &&
      Number.isInteger(inheritedMetadata) &&
      inheritedMetadata >= 0
        ? inheritedMetadata
        : options.inherited.length;
    const transcript = new TranscriptChannel(
      () => session.messages,
      // A restored compaction has replaced the original inherited prefix.
      session.messages.some((message) => message.role === "compactionSummary") ? 0 : inheritedCount,
    );
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "agent_start") acceptingFollowUps = true;
      else if (event.type === "agent_end") acceptingFollowUps = false;
      transcript.accept(event);
      if (running && event.type === "message_end" && event.message.role === "assistant")
        promptResult.lastAssistant = event.message;
      if (event.type === "tool_execution_start")
        emit("activity", `Tool: ${event.toolName}`, toolArgumentSnippet(event.args));
      if (event.type === "tool_execution_end")
        emit(
          event.isError ? "error" : "activity",
          `Tool ${event.toolName}: ${event.isError ? "failed" : "finished"}`,
        );
      if (
        (event.type === "message_update" || event.type === "message_end") &&
        event.message.role === "assistant" &&
        !countedUsage.has(event.message)
      ) {
        const usage = assistantUsage(event.message);
        if (event.type === "message_update") {
          if (usage?.reported)
            options.onEvent({
              kind: "usage",
              inputTokens: settledInput + usage.input,
              outputTokens: settledOutput + usage.output,
              costUsd:
                usage.costUsd === undefined ? settledCost : (settledCost ?? 0) + usage.costUsd,
              partial: true,
            });
        } else {
          countedUsage.add(event.message);
          if (usage) {
            settledInput += usage.input;
            settledOutput += usage.output;
            if (usage.costUsd !== undefined) settledCost = (settledCost ?? 0) + usage.costUsd;
          }
          options.onEvent({
            kind: "usage",
            inputTokens: settledInput,
            outputTokens: settledOutput,
            costUsd: settledCost,
          });
          const text = event.message.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("");
          if (text) emit("activity", text);
        }
      }
    });
    const assertOpen = () => {
      if (disposed) throw new Error("Subagent driver is disposed");
    };
    return {
      get sessionFile() {
        const file = session.sessionFile;
        return file && existsSync(file) ? file : undefined;
      },
      get sessionLeafId() {
        return sessionManager.getLeafId();
      },
      async prompt(message) {
        assertOpen();
        if (running) throw new Error("Subagent is already running; use steer instead");
        running = true;
        acceptingFollowUps = true;
        aborted = false;
        promptResult.lastAssistant = undefined;
        finalOutput = "";
        try {
          await enforceScopedModelPolicy();
          await resumePending();
          await session.prompt(message, { expandPromptTemplates: false });
          await session.waitForIdle();
          const last = getLastAssistant();
          if (aborted || last?.stopReason === "aborted") throw new Error("Subagent run aborted");
          if (last?.stopReason === "error")
            throw new Error(last.errorMessage || "Subagent model failed");
          if (last && !options.shouldPause())
            finalOutput = last.content
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join("");
        } catch (error) {
          emit("error", error instanceof Error ? error.message : String(error));
          throw error;
        } finally {
          updateResolved();
          acceptingFollowUps = false;
          running = false;
        }
      },
      async steer(message) {
        assertOpen();
        await queueAccepted("steer", message);
      },
      async followUp(message) {
        assertOpen();
        return queueAccepted("followUp", message);
      },
      snapshot() {
        return structuredClone(session.messages);
      },
      contextEntries() {
        return inheritedContextEntries(sessionManager.getBranch());
      },
      history() {
        return readHistory(sessionManager.getBranch());
      },
      historyAnchor() {
        return sessionManager.getLeafId();
      },
      appendHistory(observation, anchor) {
        const branch = sessionManager.getBranch();
        // A completion from an abandoned branch must never leak into the current one.
        if (!anchor || !branch.some((entry) => entry.id === anchor)) return false;
        const last = readHistory(branch).observations.at(-1);
        if (
          last &&
          last.path === observation.path &&
          last.run === observation.run &&
          last.text === observation.text
        )
          return true;
        sessionManager.appendCustomEntry(HISTORY_ENTRY, observation);
        emitCheckpoint();
        return true;
      },
      observeTranscript(listener) {
        assertOpen();
        return transcript.observe(listener);
      },
      output() {
        return finalOutput;
      },
      async abort() {
        if (disposed) return;
        if (running) aborted = true;
        clearPromptQueues();
        if (!abortPromise)
          abortPromise = session.abort().finally(() => {
            abortPromise = undefined;
          });
        await abortPromise;
      },
      dispose() {
        if (disposed) return shutdownPromise;
        disposed = true;
        aborted = true;
        restoreAppends();
        transcript.dispose();
        unsubscribe();
        return disposeSession();
      },
      async configure(settings) {
        assertOpen();
        if (settings.model !== undefined) {
          const { provider: nextProvider, id: nextId } = parseModelIdentity(settings.model);
          const liveScopedModels = normalizeScopedModels(getRootContext().scopedModels);
          const next = await resolveRuntimeModel(nextProvider, nextId, liveScopedModels);
          modelPreferences = getModelPreferences(options.type);
          preferenceFloor = undefined;
          await session.setModel(next);
        }
        // Pi clamps to what the model supports; re-apply after a model change either way.
        if (options.type.pinnedThinking && options.type.thinkingLevel)
          session.setThinkingLevel(options.type.thinkingLevel);
        updateResolved();
      },
      async sendUpdate(content) {
        assertOpen();
        try {
          ensurePersistedSession();
          const accepted = mailbox.accept("update", content);
          emitCheckpoint();
          // SDK session method is sendCustomMessage (ExtensionAPI calls it sendMessage).
          await session.sendCustomMessage(
            {
              customType: "subagent-update",
              content,
              display: true,
              details: buildUpdateDetails(accepted),
            },
            { triggerTurn: false },
          );
          mailbox.markEnqueued(accepted.id);
          transcript.reconcile();
        } catch (error) {
          emit("error", error instanceof Error ? error.message : String(error));
          throw error;
        }
      },
    };
  };
  const modelAliases = () => {
    const ctx = getRootContext();
    return loadModelAliases([
      path.join(getAgentDir(), "subagent-manager"),
      path.join(ctx.cwd, ".pi", "subagent-manager"),
    ]);
  };
  const listModels = (): ModelListing[] => {
    const ctx = getRootContext();
    const scoped = new Set(
      normalizeScopedModels(ctx.scopedModels).map(({ model }) => modelIdentity(model)),
    );
    const current = ctx.model ? modelIdentity(ctx.model) : undefined;
    return availableModelCandidates()
      .filter(({ model }) => model.api !== "pi-virtual")
      .map(({ model }) => ({
        model: modelIdentity(model),
        name: model.name && model.name !== model.id ? model.name : undefined,
        local: isLocalModel(model),
        endpoint: modelEndpoint(model),
        reasoning: model.reasoning,
        scoped: scoped.has(modelIdentity(model)),
        current: modelIdentity(model) === current,
      }));
  };
  const resolveModel = (query: string): string => {
    const ctx = getRootContext();
    const { aliases, diagnostics } = modelAliases();
    if (diagnostics.length) throw new Error(`Invalid model aliases: ${diagnostics.join("; ")}`);
    return resolveModelQuery(
      query,
      availableModelCandidates()
        .map(({ model }) => model)
        .filter((model) => model.api !== "pi-virtual"),
      {
        aliases,
        scoped: normalizeScopedModels(ctx.scopedModels).map(({ model }) => modelIdentity(model)),
        current: ctx.model ? modelIdentity(ctx.model) : undefined,
      },
    );
  };
  return Object.assign(createDriver, { resolveAgentSettings, listModels, resolveModel });
}
