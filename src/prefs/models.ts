const MODEL_IDENTITY = /^[^\s/]+\/[^\s]+$/;
const PROVIDER_ONLY = /^[^\s/]+$/;

function validateModelPreference(value: unknown, label: string): string {
  if (typeof value !== "string" || (!MODEL_IDENTITY.test(value) && !PROVIDER_ONLY.test(value)))
    throw new Error(`${label} must be provider/model-id or provider`);
  return value;
}

export function getModelPreferences(type: {
  models?: unknown;
  model?: unknown;
}): string[] | undefined {
  const hasModels = type.models !== undefined;
  const hasModel = type.model !== undefined;
  if (hasModels && hasModel) throw new Error("Specify either models or model, not both");
  if (hasModels) {
    if (!Array.isArray(type.models))
      throw new Error("models must be an array of provider/model-id strings");
    if (type.models.length === 0)
      throw new Error("models must not be empty; omit models to inherit the parent/default model");
    const models = type.models.map((value, index) =>
      validateModelPreference(value, `models[${index}]`),
    );
    if (new Set(models).size !== models.length)
      throw new Error("models contains duplicate entries");
    return [...models];
  }
  if (hasModel) return [validateModelPreference(type.model, "model")];
  return undefined;
}

export function modelIdentity(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`;
}

export class ModelPreferenceError extends Error {
  constructor(
    message: string,
    readonly scopedModelFiltering: boolean,
  ) {
    super(message);
  }

  get summary(): string {
    return this.scopedModelFiltering
      ? "No preferred model is available in /scoped-models; update the scope or this type's models."
      : "No preferred model is available; check provider credentials or this type's models.";
  }
}

export function selectPreferredModel(
  type: { name: string; models?: unknown; model?: unknown },
  eligibleModels: readonly { model: { provider: string; id: string } }[],
  scopedModelFiltering = true,
  preferenceFloor?: string,
  includeFloor = true,
): string | undefined {
  const preferences = getModelPreferences(type);
  if (preferences === undefined) return undefined;
  const floorIndex = preferenceFloor === undefined ? 0 : preferences.indexOf(preferenceFloor);
  if (floorIndex < 0) {
    throw new ModelPreferenceError(
      `Agent type ${JSON.stringify(type.name)} has persisted model failover floor ${JSON.stringify(preferenceFloor)}, but that model is no longer in the current models list ${JSON.stringify(preferences)}. Restore the previous models configuration or start a new session.`,
      scopedModelFiltering,
    );
  }
  const startIndex = floorIndex + (includeFloor ? 0 : 1);
  const candidates = preferences.slice(startIndex);
  const available = eligibleModels.map(({ model }) => modelIdentity(model));
  for (const preference of candidates) {
    if (available.includes(preference)) return preference;
    if (PROVIDER_ONLY.test(preference)) {
      const match = eligibleModels.find(({ model }) => model.provider === preference);
      if (match) return modelIdentity(match.model);
    }
  }
  const preferenceList = `[${candidates.join(", ")}]`;
  const availableList = available.length === 0 ? "(none)" : `[${available.join(", ")}]`;
  const floorSuffix =
    preferenceFloor === undefined ? "" : ` at or after failover floor ${preferenceFloor}`;
  if (!scopedModelFiltering) {
    throw new ModelPreferenceError(
      `Agent type ${JSON.stringify(type.name)} prefers models ${preferenceList}${floorSuffix}, but none are available. Available models: ${availableList}. Update this agent type's models list or provider credentials.`,
      false,
    );
  }
  throw new ModelPreferenceError(
    `Agent type ${JSON.stringify(type.name)} prefers scoped models ${preferenceList}${floorSuffix}, but none are available in /scoped-models. Available scoped models: ${availableList}. Update /scoped-models or this agent type's models list.`,
    true,
  );
}
