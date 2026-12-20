import { appendToLastUser, messageText } from './messages.js';
import {
  FALLBACK_MODELS,
  effortForModel,
  modelEntries,
  normalizeLiveModels,
  resolveModelId,
} from './models.js';
import {
  builtinHijack,
  looksLikeRefusal,
  parseToolCalls,
  stripBuiltinArtifacts,
  toolRetryNudge,
} from './tools.js';

function localSessionTitle(messages) {
  const text = messages.map(messageText).join('\n');
  if (!text.includes('You name conversations so the user can find them later')) return null;
  if (!/Reply with (a title for it and nothing else|only the title)/i.test(text)) return null;
  const match = text.match(/<message>\s*([\s\S]*?)\s*<\/message>/i);
  let source = match?.[1] ?? text;
  source = source.replace(/^Here is the first message of the conversation:\s*/i, '').trim();
  const line = source.split('\n').find((l) => l.trim() && !l.trim().startsWith('<'));
  let title = (line ?? 'New session').trim();
  title = title.replace(/^[`\"*_#>]+|[`\"*_#>]+$/g, '').replace(/\s+/g, ' ');
  if (title.length > 48) title = `${title.slice(0, 47).trimEnd()}…`;
  if (!title) title = 'New session';
  return title.charAt(0).toUpperCase() + title.slice(1);
}

export class Gateway {
  constructor({ client, config, logger }) {
    this.client = client;
    this.config = config;
    this.logger = logger;
    this._models = null;
    this._modelsAt = 0;
  }

  async getModels({ force = false } = {}) {
    const now = Date.now();
    if (!force && this._models && now - this._modelsAt < 5 * 60 * 1000) return this._models;
    let models = [];
    try {
      const raw = await this.client.getModels();
      models = normalizeLiveModels(raw);
    } catch (err) {
      this.logger?.debug?.(`models fetch failed, using fallback: ${err.message}`);
    }
    if (!models.length) models = FALLBACK_MODELS;
    this._models = models;
    this._modelsAt = now;
    return models;
  }

  async listModelEntries() {
    const models = await this.getModels();
    return modelEntries(models);
  }

  async resolveModel(requested, { allowClaudeFallback = false } = {}) {
    const models = await this.getModels();
    const id = resolveModelId(requested, {
      models,
      defaultModel: this.config.defaultModel,
      allowClaudeFallback,
    });
    const info = models.find((m) => m.id === id)
      || FALLBACK_MODELS.find((m) => m.id === id)
      || { id, name: id, supportedReasoningEffort: [] };
    return { id, info };
  }

  reasoningFor(modelInfo, requested) {
    return effortForModel(modelInfo, requested);
  }

  async chat(options) {
    // OpenCode sends a hidden session-title request for each new session.
    // Answering it locally avoids spending a Tusk guest request.
    const title = localSessionTitle(options.messages ?? []);
    if (title != null) {
      this.logger?.debug?.('answered OpenCode session-title request locally');
      return { text: title, images: [], citations: [], builtins: [] };
    }

    return this.client.chat({
      model: options.model,
      messages: options.messages,
      reasoningEffort: options.reasoningEffort || 'none',
      canUseTools: options.canUseTools !== false,
      signal: options.signal,
      onDelta: options.onDelta,
      onImage: options.onImage,
    });
  }

  async chatWithTools({
    model,
    messages,
    tools,
    mode = 'auto',
    forced = null,
    parallel = true,
    reasoningEffort = 'none',
    signal,
  }) {
    const maxAttempts = 3;
    let lastResult = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const current = attempt === 0
        ? messages
        : appendToLastUser(messages, toolRetryNudge(mode, forced));
      const result = await this.chat({
        model,
        messages: current,
        reasoningEffort,
        canUseTools: false,
        signal,
      });
      const calls = parseToolCalls(result.text, tools);
      if (calls) {
        const limited = parallel ? calls : calls.slice(0, 1);
        return { result, calls: limited };
      }
      const hijack = builtinHijack(result);
      const mustCall = mode === 'required' || mode === 'forced';
      const refusal = looksLikeRefusal(result.text);
      const cleaned = stripBuiltinArtifacts(result, true);
      lastResult = cleaned;
      if (!mustCall && !hijack && !refusal) {
        return { result: cleaned, calls: null };
      }
    }
    return { result: stripBuiltinArtifacts(lastResult, true), calls: null };
  }
}
