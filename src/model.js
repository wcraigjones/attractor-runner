import { complete, getModels, getProviders } from "@mariozechner/pi-ai";
import { inferProviderFromModelId, providerApiKeyPresent } from "./util.js";

function getAllModels() {
  const models = [];
  for (const provider of getProviders()) {
    for (const model of getModels(provider)) {
      models.push(model);
    }
  }
  return models;
}

function normalizeProvider(provider) {
  return String(provider ?? "").trim().toLowerCase();
}

function modelMatchesId(model, modelId) {
  return String(model.id).toLowerCase() === String(modelId).toLowerCase();
}

function scoreProvider(provider, env) {
  const p = normalizeProvider(provider);
  let score = 0;

  if (providerApiKeyPresent(p, env)) {
    score += 100;
  }

  if (p === "openrouter") {
    score += 5;
  }

  return score;
}

function chooseBestModel(models, env) {
  if (models.length === 0) return undefined;
  const sorted = [...models].sort((a, b) => {
    const providerScore = scoreProvider(b.provider, env) - scoreProvider(a.provider, env);
    if (providerScore !== 0) return providerScore;
    return String(a.id).localeCompare(String(b.id));
  });
  return sorted[0];
}

export function resolveModelForNode({ llmModel, llmProvider, cliProvider, env }) {
  const allModels = getAllModels();

  const requestedModel = String(llmModel ?? "").trim();
  const explicitProvider = normalizeProvider(llmProvider || cliProvider);

  if (!requestedModel) {
    const providerCandidates = [
      explicitProvider,
      env.OPENROUTER_API_KEY ? "openrouter" : undefined,
      env.OPENAI_API_KEY ? "openai" : undefined,
      env.ANTHROPIC_API_KEY || env.ANTHROPIC_OAUTH_TOKEN ? "anthropic" : undefined,
      env.GEMINI_API_KEY ? "google" : undefined,
    ].filter(Boolean);

    for (const provider of providerCandidates) {
      const providerModels = allModels.filter((m) => normalizeProvider(m.provider) === normalizeProvider(provider));
      if (providerModels.length > 0) {
        return chooseBestModel(providerModels, env);
      }
    }

    return chooseBestModel(allModels, env);
  }

  const providerModelPattern = requestedModel.includes("/") ? requestedModel.split("/", 2) : undefined;

  if (providerModelPattern && providerModelPattern.length === 2) {
    const [providerPart, modelPart] = providerModelPattern;
    const direct = allModels.find(
      (m) => normalizeProvider(m.provider) === normalizeProvider(providerPart) && modelMatchesId(m, modelPart),
    );
    if (direct) return direct;
  }

  if (explicitProvider) {
    const directInProvider = allModels.find(
      (m) => normalizeProvider(m.provider) === explicitProvider && modelMatchesId(m, requestedModel),
    );
    if (directInProvider) return directInProvider;
  }

  if (env.OPENROUTER_API_KEY) {
    const openrouterPreferred = allModels.find(
      (m) => normalizeProvider(m.provider) === "openrouter" && modelMatchesId(m, requestedModel),
    );
    if (openrouterPreferred) return openrouterPreferred;
  }

  const inferredProvider = inferProviderFromModelId(requestedModel);
  if (inferredProvider) {
    const inferred = allModels.find(
      (m) => normalizeProvider(m.provider) === normalizeProvider(inferredProvider) && modelMatchesId(m, requestedModel),
    );
    if (inferred && providerApiKeyPresent(inferredProvider, env)) {
      return inferred;
    }
  }

  if (env.OPENROUTER_API_KEY) {
    const openrouter = allModels.find(
      (m) => normalizeProvider(m.provider) === "openrouter" && modelMatchesId(m, requestedModel),
    );
    if (openrouter) return openrouter;
  }

  const exact = allModels.filter((m) => modelMatchesId(m, requestedModel));
  if (exact.length > 0) {
    return chooseBestModel(exact, env);
  }

  const partial = allModels.filter((m) => String(m.id).toLowerCase().includes(requestedModel.toLowerCase()));
  if (partial.length > 0) {
    return chooseBestModel(partial, env);
  }

  return undefined;
}

export async function completeText({ model, prompt, systemPrompt, env, signal }) {
  const options = { signal };

  if (normalizeProvider(model.provider) === "openrouter" && env.OPENROUTER_API_KEY) {
    options.apiKey = env.OPENROUTER_API_KEY;
  }

  if (normalizeProvider(model.provider) === "openai" && env.OPENAI_API_KEY) {
    options.apiKey = env.OPENAI_API_KEY;
  }

  if (normalizeProvider(model.provider) === "anthropic" && (env.ANTHROPIC_API_KEY || env.ANTHROPIC_OAUTH_TOKEN)) {
    options.apiKey = env.ANTHROPIC_API_KEY || env.ANTHROPIC_OAUTH_TOKEN;
  }

  if (normalizeProvider(model.provider) === "google" && env.GEMINI_API_KEY) {
    options.apiKey = env.GEMINI_API_KEY;
  }

  const response = await complete(
    model,
    {
      systemPrompt,
      messages: [
        {
          role: "user",
          content: prompt,
          timestamp: Date.now(),
        },
      ],
    },
    options,
  );

  if (response.stopReason === "error" || response.errorMessage) {
    const msg = response.errorMessage ? String(response.errorMessage) : "Model completion failed";
    throw new Error(msg);
  }

  let text = "";
  for (const block of response.content) {
    if (block.type === "text") {
      text += block.text;
    }
  }

  if (!text.trim()) {
    text = JSON.stringify(response.content, null, 2);
  }

  return { text, raw: response };
}
