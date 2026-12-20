import { InvalidRequestError, openaiErrorBody } from './errors.js';
import {
  appendToLastUser,
  buildContent,
  estimateConversationTokens,
  mergeConsecutiveUsers,
  prependSystem,
} from './messages.js';
import { writeSseData, writeSseHeaders } from './sse.js';
import {
  parseToolCalls,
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
import { normalizeTool } from './tools.js';

async function convertOpenAIMessages(input, signal) {
  const systems = [];
  const out = [];
  let imageCount = 0;

  for (let i = 0; i < input.length; i++) {
    const m = input[i];
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
      throw new InvalidRequestError(`messages[${i}] must be an object`, 'messages');
    }
    const role = m.role;

    if (role === 'system' || role === 'developer') {
      const text = contentToText(m.content);
      if (text) systems.push(text);
      continue;
    }

    if (role === 'assistant') {
      let text = contentToText(m.content);
      if (!text && typeof m.refusal === 'string') text = m.refusal;
      const calls = [];
      if (Array.isArray(m.tool_calls)) {
        for (const c of m.tool_calls) {
          const name = c?.function?.name;
          if (typeof name !== 'string' || !name || (c.type && c.type !== 'function')) {
            throw new InvalidRequestError('assistant tool_calls require type "function" and a function name', 'messages');
          }
          const args = c.function.arguments;
          calls.push({
            name,
            argumentsJson: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
          });
        }
      }
      if (m.function_call && m.function_call.name) {
        const args = m.function_call.arguments;
        calls.push({
          name: m.function_call.name,
          argumentsJson: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
        });
      }
      if (calls.length) {
        const serialized = serializeToolCalls(calls);
        text = text ? `${text}\n${serialized}` : serialized;
      }
      out.push({ role: 'assistant', content: text });
      continue;
    }

    if (role === 'tool') {
      if (typeof m.tool_call_id !== 'string' || !m.tool_call_id) {
        throw new InvalidRequestError('tool messages require tool_call_id', 'messages');
      }
      out.push({
        role: 'user',
        blocks: [{ type: 'text', text: `Tool result for call ${m.tool_call_id}: ${contentToText(m.content)}` }],
      });
      continue;
    }

    if (role === 'function') {
      if (typeof m.name !== 'string' || !m.name) {
        throw new InvalidRequestError('function messages require name', 'messages');
      }
      out.push({
        role: 'user',
        blocks: [{ type: 'text', text: `Function result for ${m.name}: ${contentToText(m.content)}` }],
      });
      continue;
    }

    if (role === 'user') {
      const blocks = [];
      if (typeof m.content === 'string') {
        blocks.push({ type: 'text', text: m.content });
      } else if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (typeof part === 'string') {
            blocks.push({ type: 'text', text: part });
            continue;
          }
          if (!part || typeof part !== 'object') continue;
          if (part.type === 'text' || part.type === 'input_text') {
            blocks.push({ type: 'text', text: String(part.text ?? '') });
          } else if (part.type === 'image_url') {
            imageCount++;
            if (imageCount > 5) {
              throw new InvalidRequestError('A conversation can carry at most 5 images (Tusk guest limit)', 'messages');
            }
            const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
            if (typeof url !== 'string' || !url) {
              throw new InvalidRequestError('image_url content part is missing a url', 'messages');
            }
            const dataUri = url.startsWith('data:') ? url : await fetchAsDataUri(url, { signal });
            blocks.push(dataUriToImageBlock(dataUri));
          } else if (part.type === 'refusal') {
            blocks.push({ type: 'text', text: String(part.refusal ?? '') });
          } else if (part.type === 'input_audio' || part.type === 'file') {
            throw new InvalidRequestError(`Unsupported content part type "${part.type}"`, 'messages');
          }
        }
      } else if (m.content != null) {
        const text = contentToText(m.content);
        if (text) blocks.push({ type: 'text', text });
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

function parseOpenAIToolChoice(raw, tools, legacy = false) {
  if (raw == null || raw === '') return { mode: tools.length ? 'auto' : 'none', forced: null };
  const checkForced = (name) => {
    if (typeof name !== 'string' || !name) {
      throw new InvalidRequestError('tool_choice object must name a function', 'tool_choice');
    }
    if (!tools.some((t) => t.name === name)) {
      throw new InvalidRequestError(`tool_choice names unknown tool "${name}"`, 'tool_choice');
    }
    return { mode: 'forced', forced: name };
  };
  if (typeof raw === 'string') {
    if (raw === 'auto') return { mode: tools.length ? 'auto' : 'none', forced: null };
    if (raw === 'none') return { mode: 'none', forced: null };
    if (raw === 'required') {
      if (!tools.length) throw new InvalidRequestError('tool_choice "required" needs at least one tool', 'tool_choice');
      return { mode: 'required', forced: null };
    }
    if (legacy) return checkForced(raw);
    throw new InvalidRequestError(`tool_choice "${raw}" is not a valid value`, 'tool_choice');
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    if (raw.type === 'function') return checkForced(raw.function?.name || raw.name);
    if (raw.type === 'web_search' || raw.type === 'web_search_preview' || raw.type === 'image_generation') {
      return { mode: tools.length ? 'auto' : 'none', forced: null };
    }
    if (legacy && typeof raw.name === 'string') return checkForced(raw.name);
  }
  throw new InvalidRequestError('tool_choice must be "auto", "none", "required" or an object naming a tool', 'tool_choice');
}

function buildUsage(inputText, outputText) {
  const promptTokens = estimateTokens(inputText);
  const completionTokens = estimateTokens(outputText);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}

export async function handleOpenAIChat(req, res, { gateway, body, signal, log }) {
  const modelRequested = typeof body.model === 'string' ? body.model.trim() : '';
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new InvalidRequestError('At least one message is required', 'messages');
  }
  if (body.messages.length > 500) {
    throw new InvalidRequestError('Too many messages (limit 500)', 'messages');
  }
  if (body.n != null && body.n !== 1) {
    throw new InvalidRequestError('Only n=1 is supported', 'n');
  }
  const resolved = await gateway.resolveModel(modelRequested, { allowClaudeFallback: false });
  const echoModel = modelRequested || resolved.id;
  const { messages, sysText } = await convertOpenAIMessages(body.messages, signal);

  const rawTools = Array.isArray(body.tools) ? body.tools : [];
  const useLegacyFunctions = rawTools.length === 0 && Array.isArray(body.functions);
  const tools = [];
  if (useLegacyFunctions) {
    for (const fn of body.functions) tools.push(normalizeTool(fn, 'functions'));
  } else {
    for (const t of rawTools) {
      if (!t || typeof t !== 'object') throw new InvalidRequestError('tools entries must be objects', 'tools');
      if (t.type === 'function') {
        tools.push(normalizeTool(t.function, 'tools'));
      } else if (t.type === 'web_search' || t.type === 'web_search_preview' || t.type === 'image_generation') {
        // Built-in upstream tools are already available by default; they are not
        // function tools that the gateway can emulate, so ignore the declaration.
      } else {
        throw new InvalidRequestError(`Unsupported tool type "${String(t.type)}"`, 'tools');
      }
    }
  }
  validateUniqueTools(tools);

  const rawChoice = body.tool_choice ?? (useLegacyFunctions ? body.function_call : undefined);
  const choice = parseOpenAIToolChoice(rawChoice, tools, useLegacyFunctions);
  const toolsActive = tools.length > 0 && choice.mode !== 'none';
  if (choice.mode === 'required' && !toolsActive) {
    throw new InvalidRequestError('tool_choice "required" needs at least one function tool', 'tool_choice');
  }

  let finalSys = sysText;
  if (toolsActive) {
    finalSys = finalSys ? `${finalSys}\n\n${toolInstructions(tools, choice.mode, choice.forced)}` : toolInstructions(tools, choice.mode, choice.forced);
  }
  let finalMessages = prependSystem(messages, finalSys);
  if (toolsActive) finalMessages = appendToLastUser(finalMessages, toolReminder(choice.mode, choice.forced));

  const reasoningEffort = gateway.reasoningFor(resolved.info, body.reasoning_effort);
  const stream = body.stream === true;
  const includeUsage = Boolean(body.stream_options?.include_usage);
  const parallel = body.parallel_tool_calls !== false;
  const inputText = [finalSys, ...finalMessages.map((m) => (m.role === 'assistant' ? m.content : m.blocks?.filter((b) => b.type === 'text').map((b) => b.text).join('')))].join('\n');

  const id = newId('chatcmpl');
  const created = Math.floor(Date.now() / 1000);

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

    const message = { role: 'assistant', content: null };
    let finishReason = 'stop';
    let outputText = '';
    if (calls && calls.length) {
      message.tool_calls = calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: c.argumentsJson },
      }));
      finishReason = 'tool_calls';
      outputText = JSON.stringify(calls.map((c) => ({ name: c.name, arguments: c.arguments })));
    } else {
      outputText = buildContent(result);
      message.content = outputText;
    }
    const usage = buildUsage(inputText, outputText);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      id,
      object: 'chat.completion',
      created,
      model: echoModel,
      choices: [{ index: 0, message, logprobs: null, finish_reason: finishReason }],
      usage,
    }));
    return;
  }

  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    writeSseHeaders(res);
    writeSseData(res, {
      id,
      object: 'chat.completion.chunk',
      created,
      model: echoModel,
      choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
    });
  };
  const sendDelta = (delta, finishReason = null) => {
    writeSseData(res, {
      id,
      object: 'chat.completion.chunk',
      created,
      model: echoModel,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    });
  };
  const finish = (finishReason, usage) => {
    sendDelta({}, finishReason);
    if (includeUsage) {
      writeSseData(res, {
        id,
        object: 'chat.completion.chunk',
        created,
        model: echoModel,
        choices: [],
        usage,
      });
    }
    writeSseData(res, '[DONE]');
    if (!res.writableEnded) res.end();
  };
  const failInStream = (err) => {
    if (!started) throw err;
    writeSseData(res, openaiErrorBody(err));
    writeSseData(res, '[DONE]');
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
    start();
    let outputText = '';
    let finishReason = 'stop';
    if (out.calls && out.calls.length) {
      const toolCalls = out.calls.map((c, index) => ({
        index,
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: c.argumentsJson },
      }));
      sendDelta({ tool_calls: toolCalls });
      finishReason = 'tool_calls';
      outputText = JSON.stringify(out.calls.map((c) => ({ name: c.name, arguments: c.arguments })));
    } else {
      outputText = buildContent(out.result);
      if (outputText) sendDelta({ content: outputText });
    }
    finish(finishReason, buildUsage(inputText, outputText));
    return;
  }

  let emitted = '';
  let result;
  try {
    result = await gateway.chat({
      model: resolved.id,
      messages: finalMessages,
      reasoningEffort,
      canUseTools: true,
      signal,
      onDelta: (delta) => {
        start();
        emitted += delta;
        sendDelta({ content: delta });
      },
      onImage: (b64) => {
        start();
        const md = `\n\n![Generated image](data:image/jpeg;base64,${b64})`;
        emitted += md;
        sendDelta({ content: md });
      },
    });
  } catch (err) {
    failInStream(err);
    return;
  }
  start();
  if (!emitted && result.text) {
    emitted = result.text;
    sendDelta({ content: emitted });
  }
  if (!emitted && result.images?.length) {
    for (const b64 of result.images) {
      const md = `\n\n![Generated image](data:image/jpeg;base64,${b64})`;
      emitted += md;
      sendDelta({ content: md });
    }
  }
  finish('stop', buildUsage(inputText, emitted));
}
