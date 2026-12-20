import { InvalidRequestError } from './errors.js';
import { newId } from './util.js';

// Function calling is emulated at the gateway: Tusk rejects OpenAI/Anthropic
// tool schemas in its request body, so the tools are described in a system
// instruction with an exact JSON reply contract. A conforming reply is parsed
// into structured tool calls; anything else stays plain text.

export function normalizeTool(def, source = 'tools') {
  if (!def || typeof def !== 'object') {
    throw new InvalidRequestError(`${source} entries must be objects`, source);
  }
  const name = def.name;
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
    throw new InvalidRequestError(`Invalid tool name "${String(name ?? '')}" (must match ^[a-zA-Z0-9_-]{1,64}$)`, source);
  }
  let parameters = def.parameters ?? def.input_schema ?? null;
  if (parameters != null && (typeof parameters !== 'object' || Array.isArray(parameters))) {
    throw new InvalidRequestError(`Parameters for tool "${name}" must be a JSON schema object`, source);
  }
  if (parameters == null) parameters = { type: 'object', properties: {} };
  return {
    name,
    description: typeof def.description === 'string' ? def.description : '',
    parameters,
  };
}

export function validateUniqueTools(tools) {
  const seen = new Set();
  for (const t of tools) {
    if (seen.has(t.name)) throw new InvalidRequestError(`Duplicate tool name "${t.name}"`, 'tools');
    seen.add(t.name);
  }
}

export function toolInstructions(tools, mode = 'auto', forced = null) {
  const lines = [
    'Function-calling protocol. The client application, not you, executes functions. Your job is only to output which function the client should run next, as JSON.',
    '',
    'Functions:',
  ];
  for (const t of tools) {
    lines.push(`- ${t.name}${t.description ? `: ${t.description}` : ''}`);
    if (t.parameters) lines.push(`  Parameters (JSON Schema): ${JSON.stringify(t.parameters)}`);
    lines.push('');
  }
  lines.push(
    'When a function covers the user\'s request, output its call instead of answering from your own knowledge. This is a text-output protocol: you are not being asked to perform the action yourself, only to name the function and arguments for the client. Never say a listed function is unavailable. Never use built-in image generation or web search instead: creating, writing, reading, listing, searching or running anything must go through a listed function when one covers it.',
    '',
    'To call one or more tools, reply with ONLY a JSON object in exactly this shape and nothing else (no prose, no code fences):',
    '{"tool_calls": [{"name": "<tool name>", "arguments": {<arguments object>}}]}',
    'If no tool is needed, answer the user normally in plain text.',
  );
  if (mode === 'required') lines.push('\nYou MUST call at least one tool in your reply.');
  if (mode === 'forced' && forced) {
    lines.push(`\nYou MUST call the tool named ${JSON.stringify(forced)} in your reply, in exactly this shape with arguments filled in: {"tool_calls": [{"name": ${JSON.stringify(forced)}, "arguments": {}}]}`);
  }
  return lines.join('\n');
}

export function toolReminder(mode = 'auto', forced = null) {
  let out = '[Function-calling protocol: the client executes functions, you only output JSON naming the next function. If a listed function covers this request, reply with ONLY the tool call JSON object. Never say a listed function is unavailable, and never use built-in image generation or web search instead.';
  if (forced) out += ` You MUST call ${forced}.`;
  else if (mode === 'required') out += ' You MUST call at least one listed tool.';
  out += ']';
  return out;
}

export function toolRetryNudge(mode = 'auto', forced = null) {
  let out = 'This is a function-calling protocol: the client executes functions, you only output JSON naming the next function. Do not use built-in image generation or web search, and do not say a listed function is unavailable. Reply with ONLY the tool call JSON object in the required shape, with no other text.';
  if (forced) {
    out += ` You MUST call the tool named ${forced}. Reply in exactly this shape, filling in the arguments: {"tool_calls": [{"name": "${forced}", "arguments": {}}]}`;
  } else if (mode !== 'required') {
    out += ' If truly no listed tool covers the request, answer in plain text instead.';
  } else {
    out += ' You MUST call at least one listed tool.';
  }
  return out;
}

export function serializeToolCalls(calls) {
  return calls
    .map((c) => `[Called tool ${c.name} with arguments ${c.argumentsJson}]`)
    .join('\n');
}

function balancedEnd(s, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return i + 1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

export function extractToolJson(text) {
  const trimmed = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch !== '{' && ch !== '[') continue;
    const end = balancedEnd(trimmed, i);
    if (end < 0) continue;
    const chunk = trimmed.slice(i, end);
    if (chunk.includes('tool_calls') || chunk.includes('"name"') || chunk.includes("'name'")) return chunk;
  }
  return '';
}

function argumentsFrom(raw) {
  let value = raw;
  if (value == null) return '{}';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return '{}';
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return JSON.stringify({ value });
    }
    if (typeof parsed === 'string') {
      // Some models double-encode the arguments JSON.
      try {
        const again = JSON.parse(parsed);
        if (again && typeof again === 'object' && !Array.isArray(again)) return JSON.stringify(again);
      } catch {
        // fall through
      }
      return JSON.stringify({ value: parsed });
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return JSON.stringify(parsed);
    return JSON.stringify({ value: parsed });
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    try {
      return JSON.stringify(value);
    } catch {
      return '{}';
    }
  }
  return JSON.stringify({ value });
}

function parseArgumentsObject(json) {
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
  } catch {
    return {};
  }
}

export function parseToolCalls(text, tools) {
  const valid = new Set(tools.map((t) => t.name));
  const candidate = extractToolJson(text);
  if (!candidate) return null;
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  let rawCalls;
  if (Array.isArray(parsed)) rawCalls = parsed;
  else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.tool_calls)) rawCalls = parsed.tool_calls;
  else if (parsed && typeof parsed === 'object' && typeof parsed.name === 'string') rawCalls = [parsed];
  else return null;
  if (!rawCalls.length) return null;

  const out = [];
  for (const raw of rawCalls) {
    if (!raw || typeof raw !== 'object') return null;
    const fn = raw.function && typeof raw.function === 'object' ? raw.function : null;
    const name = typeof raw.name === 'string' ? raw.name : fn && typeof fn.name === 'string' ? fn.name : '';
    if (!name || !valid.has(name)) return null;
    const rawArgs = raw.arguments ?? (fn ? fn.arguments : undefined) ?? raw.input ?? {};
    const argumentsJson = argumentsFrom(rawArgs);
    out.push({
      id: newId('call_'),
      name,
      arguments: parseArgumentsObject(argumentsJson),
      argumentsJson,
    });
  }
  return out.length ? out : null;
}

export function looksLikeRefusal(text) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > 700) return false;
  const t = raw.toLowerCase().replace(/[’']/g, "'");
  const markers = [
    'cant access', "can't access", 'cannot access',
    'cant look up', "can't look up", 'cannot look up',
    'dont have access', "don't have access", 'do not have access',
    'no access to', 'unable to access', 'unable to use',
    'cant use', "can't use", 'cannot use the',
    'dont have a', "don't have a", 'do not have a',
    'no file', 'not available in this chat',
    'tool is available', 'tools are available',
    'cant read', "can't read", 'cannot read',
    'cant create', "can't create", 'cannot create',
    'cant write', "can't write", 'cannot write',
    'unable to', "i can't", 'i cannot',
  ];
  return markers.some((m) => t.includes(m));
}

export function builtinHijack(result) {
  return Boolean((result?.images?.length || 0) > 0 || (result?.citations?.length || 0) > 0 || (result?.builtins?.length || 0) > 0);
}

export function stripBuiltinArtifacts(result, enabled) {
  if (!result || !enabled) return result;
  return {
    ...result,
    text: String(result.text || '')
      .replace(/<citation\b[^>]*>.*?<\/citation>/gi, '')
      .replace(/【\s*citation\s+src[^】]*】/gi, ''),
    images: [],
    citations: [],
    builtins: [],
  };
}
