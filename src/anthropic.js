import { InvalidRequestError, anthropicErrorBody } from './errors.js';
import {
  appendToLastUser,
  buildContent,
  imageMarkdown,
  mergeConsecutiveUsers,
  prependSystem,
  systemToText,
} from './messages.js';
import { writeSseEvent, writeSseHeaders } from './sse.js';
import {
  normalizeTool,
  serializeToolCalls,
  toolInstructions,
  toolReminder,
  validateUniqueTools,
} from './tools.js';
import {
  contentToText,
  dataUriToImageBlock,
  estimateTokens,
  fetchAsDataUri,
  newId,
} from './util.js';

function toolUseId(call) {
  if (call.id?.startsWith('call_')) return `toolu_${call.id.slice(5)}`;
  return `toolu_${String(call.id || newId('')).replace(/[^a-zA-Z0-9]/g, '')}`;
}

function toolResultText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (typeof b === 'string') return b;
        if (b && typeof b === 'object' && typeof b.text === 'string') return b.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

async function convertAnthropicMessages(input, system, signal) {
  const systems = [];
  const topSystem = systemToText(system);
  if (topSystem) systems.push(topSystem);
  const out = [];
  let imageCount = 0;

  for (let i = 0; i < input.length; i++) {
    const m = input[i];
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
      throw new InvalidRequestError(`messages[${i}] must be an object`, 'messages');
    }
    const role = m.role;

    if (role === 'system') {
      const text = typeof m.content === 'string' ? m.content : systemToText(m.content);
      if (text) systems.push(text);
      continue;
    }

    if (role === 'assistant') {
      let text = '';
      const calls = [];
      if (typeof m.content === 'string') {
        text = m.content;
      } else if (Array.isArray(m.content)) {
        for (const block of m.content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'text') text += String(block.text ?? '');
          else if (block.type === 'tool_use') {
            if (typeof block.name !== 'string' || !block.name) {
              throw new InvalidRequestError('assistant tool_use blocks require a name', 'messages');
            }
            calls.push({
              name: block.name,
              argumentsJson: JSON.stringify(block.input ?? {}),
            });
          }
          // thinking / redacted_thinking blocks are not forwarded
        }
      }
      if (calls.length) {
        const serialized = serializeToolCalls(calls);
        text = text ? `${text}\n${serialized}` : serialized;
      }
      out.push({ role: 'assistant', content: text });
      continue;
    }

    if (role === 'user') {
      const blocks = [];
      if (typeof m.content === 'string') {
        blocks.push({ type: 'text', text: m.content });
      } else if (Array.isArray(m.content)) {
        for (const block of m.content) {
          if (typeof block === 'string') {
            blocks.push({ type: 'text', text: block });
            continue;
          }
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'text') {
            blocks.push({ type: 'text', text: String(block.text ?? '') });
          } else if (block.type === 'image') {
            imageCount++;
            if (imageCount > 5) {
              throw new InvalidRequestError('A conversation can carry at most 5 images (Duck.ai free limit)', 'messages');
            }
            const source = block.source || {};
            let dataUri = '';
            if (source.type === 'base64') {
              const media = source.media_type || 'image/png';
              if (typeof source.data !== 'string' || !source.data) {
                throw new InvalidRequestError('image base64 source is missing data', 'messages');
              }
              dataUri = `data:${media};base64,${source.data}`;
            } else if (source.type === 'url' && typeof source.url === 'string') {
              dataUri = await fetchAsDataUri(source.url, { signal });
            } else {
              throw new InvalidRequestError('Unsupported image source type (use base64 or url)', 'messages');
            }
            blocks.push(dataUriToImageBlock(dataUri));
          } else if (block.type === 'tool_result') {
            if (typeof block.tool_use_id !== 'string' || !block.tool_use_id) {
              throw new InvalidRequestError('tool_result blocks require tool_use_id', 'messages');
            }
            const prefix = block.is_error ? 'Tool error for call' : 'Tool result for call';
            blocks.push({
              type: 'text',
              text: `${prefix} ${block.tool_use_id}: ${toolResultText(block.content)}`,
            });
            if (Array.isArray(block.content)) {
              for (const inner of block.content) {
                if (inner && typeof inner === 'object' && inner.type === 'image') {
                  imageCount++;
                  if (imageCount > 5) {
                    throw new InvalidRequestError('A conversation can carry at most 5 images (Duck.ai free limit)', 'messages');
                  }
                  const source = inner.source || {};
                  if (source.type === 'base64' && typeof source.data === 'string') {
                    const media = source.media_type || 'image/png';
                    blocks.push(dataUriToImageBlock(`data:${media};base64,${source.data}`));
                  } else if (source.type === 'url' && typeof source.url === 'string') {
                    blocks.push(dataUriToImageBlock(await fetchAsDataUri(source.url, { signal })));
                  }
                }
              }
            }
          }
          // thinking / redacted_thinking / document blocks are ignored
        }
      }
      if (!blocks.length) blocks.push({ type: 'text', text: '' });
      out.push({ role: 'user', blocks });
      continue;
    }

    throw new InvalidRequestError(`Unsupported message role "${String(role)}"`, 'messages');
  }

  if (!out.length) {
    throw new InvalidRequestError('At least one non-system message is required', 'messages');
  }
  return { messages: mergeConsecutiveUsers(out), sysText: systems.join('\n\n') };
}

function parseAnthropicToolChoice(raw, tools) {
  if (raw == null) return { mode: tools.length ? 'auto' : 'none', forced: null };
  let type = raw;
  let name = null;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    type = raw.type;
    name = raw.name;
  }
  if (type === 'auto') return { mode: tools.length ? 'auto' : 'none', forced: null };
  if (type === 'none') return { mode: 'none', forced: null };
  if (type === 'any' || type === 'required') {
    if (!tools.length) throw new InvalidRequestError('tool_choice "any" needs at least one tool', 'tool_choice');
    return { mode: 'required', forced: null };
  }
  if (type === 'tool') {
    if (typeof name !== 'string' || !name) throw new InvalidRequestError('tool_choice type "tool" requires a name', 'tool_choice');
    if (!tools.some((t) => t.name === name)) {
      throw new InvalidRequestError(`tool_choice names unknown tool "${name}"`, 'tool_choice');
    }
    return { mode: 'forced', forced: name };
  }
  throw new InvalidRequestError('tool_choice must be {type:"auto"}, {type:"any"}, {type:"tool",name}, or {type:"none"}', 'tool_choice');
}

function buildUsage(inputTokens, outputText) {
  return {
    input_tokens: inputTokens,
    output_tokens: estimateTokens(outputText),
  };
}

function anthropicStreamErrorEvent(err) {
  const body = anthropicErrorBody(err);
  return { type: 'error', error: body.error };
}

export async function handleAnthropicMessages(req, res, { gateway, body, signal, log }) {
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new InvalidRequestError('messages must be a non-empty array', 'messages');
  }
  if (body.messages.length > 500) {
    throw new InvalidRequestError('Too many messages (limit 500)', 'messages');
  }
  if (body.max_tokens != null && (typeof body.max_tokens !== 'number' || body.max_tokens <= 0)) {
    throw new InvalidRequestError('max_tokens must be a positive integer', 'max_tokens');
  }

  const modelRequested = typeof body.model === 'string' ? body.model.trim() : '';
  const resolved = await gateway.resolveModel(modelRequested, { allowClaudeFallback: true });
  const echoModel = modelRequested || resolved.id;
  const { messages, sysText } = await convertAnthropicMessages(body.messages, body.system, signal);

  const tools = [];
  if (body.tools != null) {
    if (!Array.isArray(body.tools)) throw new InvalidRequestError('tools must be an array', 'tools');
    for (const t of body.tools) tools.push(normalizeTool(t, 'tools'));
    validateUniqueTools(tools);
  }
  const choice = parseAnthropicToolChoice(body.tool_choice, tools);
  const toolsActive = tools.length > 0 && choice.mode !== 'none';

  let finalSys = sysText;
  if (toolsActive) {
    finalSys = finalSys
      ? `${finalSys}\n\n${toolInstructions(tools, choice.mode, choice.forced)}`
      : toolInstructions(tools, choice.mode, choice.forced);
  }
  let finalMessages = prependSystem(messages, finalSys);
  if (toolsActive) finalMessages = appendToLastUser(finalMessages, toolReminder(choice.mode, choice.forced));

  let requestedEffort = body.reasoning_effort;
  if (!requestedEffort && body.output_config && typeof body.output_config.effort === 'string') {
    requestedEffort = body.output_config.effort;
  }
  if (!requestedEffort && body.thinking && body.thinking.type && body.thinking.type !== 'disabled') {
    requestedEffort = 'low';
  }
  const reasoningEffort = gateway.reasoningFor(resolved.info, requestedEffort);
  const stream = body.stream === true;
  const parallel = body.tool_choice?.disable_parallel_tool_use !== true;

  const inputTokens = estimateTokens(
    [
      finalSys,
      ...finalMessages.map((m) => (m.role === 'assistant' ? m.content : m.blocks?.filter((b) => b.type === 'text').map((b) => b.text).join(''))),
      toolsActive ? JSON.stringify(tools) : '',
    ].join('\n'),
  );
  const id = newId('msg_');

  if (!stream) {
    let result;
    let calls = null;
    if (toolsActive) {
      const out = await gateway.chatWithTools({
        model: resolved.id,
        messages: finalMessages,
        tools,
        mode: choice.mode,
        forced: choice.forced,
        parallel,
        reasoningEffort,
        signal,
      });
      result = out.result;
      calls = out.calls;
    } else {
      result = await gateway.chat({
        model: resolved.id,
        messages: finalMessages,
        reasoningEffort,
        canUseTools: true,
        signal,
      });
    }

    if (calls && calls.length) {
      const content = calls.map((c) => ({
        type: 'tool_use',
        id: toolUseId(c),
        name: c.name,
        input: c.arguments,
      }));
      const outputText = JSON.stringify(calls.map((c) => ({ name: c.name, input: c.arguments })));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        id,
        type: 'message',
        role: 'assistant',
        model: echoModel,
        content,
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: buildUsage(inputTokens, outputText),
      }));
      return;
    }

    const text = buildContent(result);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      id,
      type: 'message',
      role: 'assistant',
      model: echoModel,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: buildUsage(inputTokens, text),
    }));
    return;
  }

  let started = false;
  let blockOpen = false;
  let emitted = '';
  const startStream = () => {
    if (started) return;
    started = true;
    writeSseHeaders(res);
    writeSseEvent(res, 'message_start', {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model: echoModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: 0 },
      },
    });
  };
  const startTextBlock = () => {
    startStream();
    if (blockOpen) return;
    blockOpen = true;
    writeSseEvent(res, 'content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    });
  };
  const sendTextDelta = (text) => {
    if (!text) return;
    startTextBlock();
    emitted += text;
    writeSseEvent(res, 'content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    });
  };
  const finishStream = (stopReason) => {
    startStream();
    if (blockOpen) {
      writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
      blockOpen = false;
    }
    writeSseEvent(res, 'message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: estimateTokens(emitted) },
    });
    writeSseEvent(res, 'message_stop', { type: 'message_stop' });
    if (!res.writableEnded) res.end();
  };
  const failInStream = (err) => {
    if (!started) throw err;
    writeSseEvent(res, 'error', anthropicStreamErrorEvent(err));
    if (!res.writableEnded) res.end();
    log?.debug?.(`mid-stream error: ${err.message}`);
  };

  if (toolsActive) {
    let out;
    try {
      out = await gateway.chatWithTools({
        model: resolved.id,
        messages: finalMessages,
        tools,
        mode: choice.mode,
        forced: choice.forced,
        parallel,
        reasoningEffort,
        signal,
      });
    } catch (err) {
      failInStream(err);
      return;
    }
    startStream();
    if (out.calls && out.calls.length) {
      for (let i = 0; i < out.calls.length; i++) {
        const c = out.calls[i];
        const blockId = toolUseId(c);
        writeSseEvent(res, 'content_block_start', {
          type: 'content_block_start',
          index: i,
          content_block: { type: 'tool_use', id: blockId, name: c.name, input: {} },
        });
        writeSseEvent(res, 'content_block_delta', {
          type: 'content_block_delta',
          index: i,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(c.arguments) },
        });
        writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: i });
        emitted += JSON.stringify(c.arguments);
      }
      finishStream('tool_use');
      return;
    }
    const text = buildContent(out.result);
    if (text) sendTextDelta(text);
    finishStream('end_turn');
    return;
  }

  let result;
  try {
    result = await gateway.chat({
      model: resolved.id,
      messages: finalMessages,
      reasoningEffort,
      canUseTools: true,
      signal,
      onDelta: (delta) => sendTextDelta(delta),
      onImage: (b64) => sendTextDelta(imageMarkdown(b64)),
    });
  } catch (err) {
    failInStream(err);
    return;
  }
  if (!emitted && result.text) {
    sendTextDelta(result.text);
  }
  if (!emitted && result.images?.length) {
    for (const b64 of result.images) sendTextDelta(imageMarkdown(b64));
  }
  finishStream('end_turn');
}

export function handleAnthropicCountTokens(req, res, { body }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new InvalidRequestError('Request body must be a JSON object');
  }
  const parts = [systemToText(body.system)];
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (!m || typeof m !== 'object') continue;
      if (typeof m.content === 'string') parts.push(m.content);
      else if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b && typeof b === 'object') {
            if (typeof b.text === 'string') parts.push(b.text);
            else if (b.type === 'tool_use') parts.push(`${b.name} ${JSON.stringify(b.input ?? {})}`);
            else if (b.type === 'tool_result') parts.push(toolResultText(b.content));
          }
        }
      }
    }
  }
  if (Array.isArray(body.tools)) parts.push(JSON.stringify(body.tools));
  const inputTokens = estimateTokens(parts.filter(Boolean).join('\n'));
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ input_tokens: inputTokens }));
}
