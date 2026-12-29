import type { Api, Model, MutableModels } from "@earendil-works/pi-ai";

/** These subscription picks require the selected account's live model list. */
export const codexAccountCatalogModelIds: ReadonlySet<string> = new Set([
  "gpt-6.1-terra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
]);

/** Preserve existing Spark selections and the subscription-specific Terra effort floor. */
export function supplementPiModels(models: MutableModels): MutableModels {
  for (const providerId of ["openai", "openai-codex"]) {
    const provider = models.getProvider(providerId);
    if (!provider) continue;
    const subscription = providerId === "openai-codex";
    const terra = models.getModel(providerId, "gpt-6.1-terra");
    if (!terra) continue;
    const limitEffort = subscription && terra.thinkingLevelMap?.off !== null;
    const id = "gpt-5.3-codex-spark";
    const addSpark = !models.getModel(providerId, id);
    if (!limitEffort && !addSpark) continue;
    const entries = provider
      .getModels()
      .map((model) =>
        limitEffort && model.id === terra.id
          ? { ...model, thinkingLevelMap: { ...model.thinkingLevelMap, off: null } }
          : model,
      );
    if (addSpark) {
      const spark: Model<Api> = {
        type: "chat",
        id,
        name: "GPT-5.3 Codex Spark",
        provider: providerId,
        api: terra.api,
        baseUrl: terra.baseUrl,
        reasoning: true,
        input: subscription ? ["text"] : ["text", "image"],
        inputLimits: subscription ? undefined : terra.inputLimits,
        cost: { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: subscription ? 128_000 : 32_000,
        thinkingLevelMap: subscription
          ? { xhigh: "xhigh", minimal: "low" }
          : {
              off: null,
              minimal: null,
              low: "low",
              medium: "medium",
              high: "high",
              xhigh: "xhigh",
              max: null,
            },
        compat: subscription
          ? { supportsOpenAIGrammarTools: true }
          : { supportsStrictMode: true, supportsOpenAIGrammarTools: true },
      };
      const next = entries.findIndex((model) => model.id > id);
      entries.splice(next < 0 ? entries.length : next, 0, spark);
    }
    models.setProvider({ ...provider, getModels: () => entries });
  }
  return models;
}
