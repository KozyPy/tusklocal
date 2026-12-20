import { InvalidRequestError } from './errors.js';

// Verified against the guest (no account) flow on new.tusksearch.com. The
// public providers list has 42 models marked isPremium:false, but the guest
// conversation endpoint currently only allows the default "Brainiac" model.
// Other free-looking models answer 403 "Sign up for a free account to use
// this model", so they are intentionally not advertised here.
export const GUEST_MODEL_ID = 'efb6b775-3a32-4b74-8e8a-3fbb6f9627d4';

export const FALLBACK_MODELS = [
  {
    id: 'brainiac',
    name: 'Brainiac',
    provider: 'openrouter',
    upstreamId: GUEST_MODEL_ID,
    upstreamModel: 'qwen/qwen4-35b-a3b',
    guestAccess: true,
    supportsImageUpload: false,
    supportedReasoningEffort: [],
  },
];

const ALIASES = new Map([
  ['brainiac', 'brainiac'],
  ['tusk', 'brainiac'],
  ['tusklocal', 'brainiac'],
  ['free', 'brainiac'],
  ['gpt', 'brainiac'],
  ['haiku', 'brainiac'],
  ['mini', 'brainiac'],
  ['sonnet', 'brainiac'],
  ['opus', 'brainiac'],
  ['auto', 'brainiac'],
  ['default', 'brainiac'],
  ['model', 'brainiac'],
  ['chat', 'brainiac'],
  ['gpt-6-luna', 'brainiac'],
  ['gpt-5.4-mini', 'brainiac'],
  ['claude-sonnet-4-5', 'brainiac'],
  ['claude-sonnet-4-5-20250929', 'brainiac'],
  ['qwen/qwen4-35b-a3b', 'brainiac'],
  ['qwen4-35b-a3b', 'brainiac'],
  [GUEST_MODEL_ID, 'brainiac'],
]);

// All Claude-style aliases map to the same guest model. This keeps Claude
// Code and OpenCode defaults working without inventing a paid Claude model.
const CLAUDE_PATTERN = /^claude[-_/]|^claude$/i;
const OPENAI_PATTERN = /^(gpt|openai)[-_/]|^gpt-/i;
const GENERIC_PATTERN = /^(auto|default|model|chat|gpt-6-luna|gpt-5\.4-mini|haiku|sonnet|opus)$/i;

function normalizeRequested(requested) {
  return String(requested ?? '')
    .trim()
    .toLowerCase()
    .replace(/^tusklocal\//, '')
    .replace(/^tusk\//, '')
    .replace(/^openai\//, '')
    .replace(/\s+/g, '-');
}

export function resolveModelId(requested, { models = FALLBACK_MODELS, defaultModel = 'brainiac', allowClaudeFallback = false } = {}) {
  const raw = String(requested ?? '').trim();
  if (!raw) return normalizeRequested(defaultModel) || 'brainiac';
  const key = normalizeRequested(raw);
  if (ALIASES.has(key)) return ALIASES.get(key);
  if (models.some((m) => m.id === key)) return key;
  if (CLAUDE_PATTERN.test(key) || OPENAI_PATTERN.test(key) || GENERIC_PATTERN.test(key)) {
    return 'brainiac';
  }
  if (allowClaudeFallback) return 'brainiac';
  throw new InvalidRequestError(
    `Model "${raw}" is not available on the free guest tier. Available: ${models.map((m) => m.id).join(', ')}`,
    'model',
    'model_not_found',
  );
}

export function modelEntries(models) {
  const canonical = models.map((m) => ({
    id: m.id,
    object: 'model',
    created: 0,
    owned_by: 'tusklocal',
    name: m.name,
    upstream: m.upstreamModel || m.name,
    guest_access: m.guestAccess !== false,
  }));
  const aliases = [...ALIASES.entries()]
    .filter(([id, target]) => id !== target && models.some((m) => m.id === target) && !models.some((m) => m.id === id))
    .map(([id, target]) => {
      const base = models.find((m) => m.id === target);
      return {
        id,
        object: 'model',
        created: 0,
        owned_by: 'tusklocal',
        name: `${base.name} alias`,
        upstream: base.upstreamModel || base.name,
        alias_of: target,
        guest_access: true,
      };
    });
  return [...canonical, ...aliases];
}

// The guest endpoint accepts just one aiModelId. Keep the public model shape
// from /api/v2/chat/providers for diagnostics, but only expose guest models.
export function normalizeLiveModels(raw) {
  const providers = Array.isArray(raw?.providers) ? raw.providers : [];
  const guest = providers
    .filter((p) => p && typeof p.key === 'string' && p.isPremium === false)
    .map((p) => ({
      id: p.key,
      name: p.label || p.displayName || p.key,
      provider: String(p.providerName || '').toLowerCase(),
      upstreamId: p.key,
      guestAccess: true,
      supportsImageUpload: Boolean(p.hasImageUpload),
      supportedReasoningEffort: [],
    }));
  // Only the verified guest model is usable without an account. Other free
  // entries are recorded in the raw providers response but not advertised.
  const verified = guest.filter((m) => m.id === GUEST_MODEL_ID);
  return verified.length ? [...FALLBACK_MODELS] : FALLBACK_MODELS;
}

export function effortForModel(modelInfo, requested) {
  const supported = Array.isArray(modelInfo?.supportedReasoningEffort) ? modelInfo.supportedReasoningEffort : [];
  if (!supported.length) return 'none';
  const effort = String(requested ?? 'none').toLowerCase();
  if (['minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort)) return 'low';
  return supported.includes(effort) ? effort : 'none';
}

export function upstreamIdFor(modelId) {
  return modelId === 'brainiac' ? GUEST_MODEL_ID : String(modelId);
}
