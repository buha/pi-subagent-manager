import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { THINKING_LEVELS, type ThinkingLevel } from "../types.ts";

export interface ModelCandidate {
  provider: string;
  id: string;
  name?: string;
  baseUrl?: string;
  reasoning?: boolean;
}

export interface ModelListing {
  model: string;
  name?: string;
  local: boolean;
  endpoint?: string;
  reasoning?: boolean;
  scoped: boolean;
  current: boolean;
}

export class ModelMatchError extends Error {
  constructor(
    message: string,
    readonly candidates: string[],
  ) {
    super(message);
  }
}

const LOCAL_HOST =
  /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[^.]+\.local|host\.docker\.internal)$/i;

/** host:port of a model endpoint, or undefined when it has no parseable URL. */
export function modelEndpoint(model: ModelCandidate): string | undefined {
  if (!model.baseUrl) return undefined;
  try {
    const url = new URL(model.baseUrl);
    return url.port ? `${url.hostname}:${url.port}` : url.hostname;
  } catch {
    return undefined;
  }
}

export function isLocalModel(model: ModelCandidate): boolean {
  const endpoint = modelEndpoint(model);
  if (!endpoint) return false;
  return LOCAL_HOST.test(endpoint.replace(/:\d+$/, ""));
}

const identity = (model: ModelCandidate) => `${model.provider}/${model.id}`;
const compact = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "");

function haystack(model: ModelCandidate): string {
  const endpoint = modelEndpoint(model);
  return [
    model.provider,
    model.id,
    model.name ?? "",
    endpoint ?? "",
    endpoint?.match(/:(\d+)$/)?.[1] ?? "",
    isLocalModel(model) ? "local" : "",
  ]
    .join(" ")
    .toLowerCase();
}

function tokenMatches(token: string, text: string): boolean {
  if (text.includes(token)) return true;
  const squashed = compact(token);
  return squashed.length > 0 && compact(text).includes(squashed);
}

/** Lower-cased alias map; values are model queries, so they may be fuzzy too. */
export type ModelAliases = Record<string, string>;

export function loadModelAliases(directories: string[]): {
  aliases: ModelAliases;
  diagnostics: string[];
} {
  const aliases: ModelAliases = {};
  const diagnostics: string[] = [];
  for (const directory of directories) {
    const file = join(directory, "model-aliases.json");
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("must be a JSON object of alias -> model query");
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value !== "string" || !value.trim())
          throw new Error(`alias ${JSON.stringify(key)} must map to a non-empty string`);
        aliases[key.trim().toLowerCase()] = value.trim();
      }
    } catch (error) {
      diagnostics.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { aliases, diagnostics };
}

/** Words that describe the request rather than the model ("qwen4 agent", "the opus model"). */
const FILLER = new Set(["agent", "model", "the", "a", "an", "subagent", "llm", "using", "with"]);

export interface ResolveModelOptions {
  aliases?: ModelAliases;
  /** Identities in /scoped-models; used only to break ties between otherwise equal matches. */
  scoped?: readonly string[];
  /** The root's current model identity; also a tie-breaker. */
  current?: string;
}

/**
 * Resolve a loose user phrase ("qwen4", "local qwen", "opus 4", "8001") to one provider/model-id.
 * Exact identities and ids win; otherwise every word must appear in the provider, id, display
 * name, endpoint host:port or the "local" tag. Ambiguity is an error that lists the candidates.
 */
export function resolveModelQuery(
  query: string,
  candidates: readonly ModelCandidate[],
  options: ResolveModelOptions = {},
): string {
  const raw = query.trim();
  if (!raw) throw new ModelMatchError("Model query must not be empty", []);
  const aliased = options.aliases?.[raw.toLowerCase()];
  if (aliased !== undefined && aliased.toLowerCase() !== raw.toLowerCase())
    return resolveModelQuery(aliased, candidates, { ...options, aliases: undefined });
  const lower = raw.toLowerCase();
  const exact = candidates.filter((model) => identity(model).toLowerCase() === lower);
  if (exact.length === 1) return identity(exact[0]);
  const byId = candidates.filter(
    (model) => model.id.toLowerCase() === lower || model.name?.toLowerCase() === lower,
  );
  if (byId.length === 1) return identity(byId[0]);
  const tokens = lower.split(/[\s,]+/).filter((token) => token && !FILLER.has(token));
  if (tokens.length === 0)
    throw new ModelMatchError(`Model query ${JSON.stringify(raw)} names no model`, []);
  let matches =
    byId.length > 1
      ? byId
      : candidates.filter((model) => {
          const text = haystack(model);
          return tokens.every((token) => tokenMatches(token, text));
        });
  if (matches.length > 1) {
    // Prefer models the user already curated, then the root's own model.
    const scoped = new Set(options.scoped ?? []);
    const inScope = matches.filter((model) => scoped.has(identity(model)));
    if (inScope.length === 1) return identity(inScope[0]);
    if (inScope.length > 1) matches = inScope;
    const current = matches.filter((model) => identity(model) === options.current);
    if (current.length === 1) return identity(current[0]);
  }
  if (matches.length === 1) return identity(matches[0]);
  const describe = (model: ModelCandidate) => {
    const tags = [isLocalModel(model) ? `local ${modelEndpoint(model)}` : modelEndpoint(model)]
      .filter(Boolean)
      .join(", ");
    return tags ? `${identity(model)} (${tags})` : identity(model);
  };
  if (matches.length > 1) {
    const listed = matches.slice(0, 12).map(describe);
    throw new ModelMatchError(
      `Model query ${JSON.stringify(raw)} is ambiguous; it matches ${matches.length} models: ${listed.join("; ")}. ` +
        `Pass the full provider/model-id, add a qualifier such as "local", a provider or a port, ` +
        `or ask the user which one they mean. Users can pin a phrase in subagent-manager/model-aliases.json.`,
      matches.map(identity),
    );
  }
  const near = candidates
    .map((model) => ({
      model,
      hits: tokens.filter((token) => tokenMatches(token, haystack(model))).length,
    }))
    .filter(({ hits }) => hits > 0)
    .sort((a, b) => b.hits - a.hits)
    .slice(0, 8)
    .map(({ model }) => describe(model));
  throw new ModelMatchError(
    `No available model matches ${JSON.stringify(raw)}.` +
      (near.length ? ` Closest: ${near.join("; ")}.` : "") +
      ` Call agent_models to list available models.`,
    [],
  );
}

const THINKING_ALIASES: Record<string, ThinkingLevel> = {
  none: "off",
  no: "off",
  disabled: "off",
  min: "minimal",
  lo: "low",
  med: "medium",
  mid: "medium",
  normal: "medium",
  default: "medium",
  hi: "high",
  "extra-high": "xhigh",
  extrahigh: "xhigh",
  "very-high": "xhigh",
  veryhigh: "xhigh",
  "x-high": "xhigh",
  maximum: "max",
  highest: "max",
};

/** Accept loose effort words ("med", "extra high", "none"); reject anything else. */
export function parseThinkingLevel(value: string): ThinkingLevel {
  const key = value.trim().toLowerCase().replace(/\s+/g, "-");
  if ((THINKING_LEVELS as readonly string[]).includes(key)) return key as ThinkingLevel;
  const alias = THINKING_ALIASES[key] ?? THINKING_ALIASES[key.replace(/-/g, "")];
  if (alias) return alias;
  throw new Error(
    `Unknown thinking level ${JSON.stringify(value)}; use one of ${THINKING_LEVELS.join(", ")}`,
  );
}
