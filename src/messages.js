import { contentToText, estimateTokens } from './util.js';

export function mergeConsecutiveUsers(messages) {
  const out = [];
  for (const msg of messages) {
    const prev = out[out.length - 1];
    if (msg.role === 'user' && prev?.role === 'user') {
      const prevBlocks = Array.isArray(prev.blocks) ? prev.blocks : [{ type: 'text', text: prev.content || '' }];
      const newBlocks = Array.isArray(msg.blocks) ? msg.blocks : [{ type: 'text', text: msg.content || '' }];
      out[out.length - 1] = { role: 'user', blocks: [...prevBlocks, ...newBlocks] };
    } else {
      out.push(msg);
    }
  }
  return out;
}

function cloneUserMessage(msg) {
  return {
    ...msg,
    blocks: Array.isArray(msg.blocks)
      ? msg.blocks.map((b) => ({ ...b }))
      : [{ type: 'text', text: msg.content || '' }],
  };
}

// Tusk only accepts user/assistant roles, so system text is folded into
// the first user message. We merge it into the existing text block (instead
// of adding a second text part) to keep the wire shape the live service
// accepts: one text part per user turn.
export function prependSystem(messages, sysText) {
  if (!sysText || !String(sysText).trim()) return messages;
  const out = messages.slice();
  const idx = out.findIndex((m) => m.role === 'user');
  if (idx === -1) {
    out.unshift({ role: 'user', blocks: [{ type: 'text', text: String(sysText) }] });
    return out;
  }
  const cloned = cloneUserMessage(out[idx]);
  const textBlock = cloned.blocks.find((b) => b && b.type === 'text');
  if (textBlock) {
    const existing = String(textBlock.text ?? '');
    textBlock.text = existing ? `${sysText}\n\n${existing}` : String(sysText);
  } else {
    cloned.blocks.unshift({ type: 'text', text: String(sysText) });
  }
  out[idx] = cloned;
  return out;
}

export function appendToLastUser(messages, text) {
  const out = messages.slice();
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i].role !== 'user') continue;
    const cloned = cloneUserMessage(out[i]);
    let textBlock = null;
    for (let j = cloned.blocks.length - 1; j >= 0; j--) {
      if (cloned.blocks[j]?.type === 'text') {
        textBlock = cloned.blocks[j];
        break;
      }
    }
    if (textBlock) {
      const existing = String(textBlock.text ?? '');
      textBlock.text = existing ? `${existing}\n\n${text}` : text;
    } else {
      cloned.blocks.push({ type: 'text', text });
    }
    out[i] = cloned;
    return out;
  }
  out.push({ role: 'user', blocks: [{ type: 'text', text }] });
  return out;
}

export function messageText(msg) {
  if (!msg) return '';
  if (msg.role === 'assistant') return String(msg.content ?? '');
  if (Array.isArray(msg.blocks)) {
    return msg.blocks
      .filter((b) => b && b.type === 'text')
      .map((b) => String(b.text ?? ''))
      .join('');
  }
  return contentToText(msg.content);
}

export function conversationText(messages, sysText = '', extra = '') {
  const parts = [];
  if (sysText) parts.push(String(sysText));
  for (const m of messages) parts.push(messageText(m));
  if (extra) parts.push(String(extra));
  return parts.join('\n');
}

export function estimateConversationTokens(messages, sysText = '', extra = '') {
  return estimateTokens(conversationText(messages, sysText, extra));
}

export function imageMarkdown(b64) {
  return `\n\n![Generated image](data:image/jpeg;base64,${b64})`;
}

export function buildContent(result) {
  let content = String(result?.text ?? '');
  for (const b64 of result?.images ?? []) content += imageMarkdown(b64);
  return content;
}

export function systemToText(system) {
  if (system == null) return '';
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object' && typeof block.text === 'string') return block.text;
        return '';
      })
      .filter(Boolean)
      .join('\n\n');
  }
  if (typeof system === 'object' && typeof system.text === 'string') return system.text;
  return '';
}
