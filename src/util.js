import crypto from 'node:crypto';
import { InvalidRequestError } from './errors.js';

export function newId(prefix) {
  return `${prefix}${crypto.randomBytes(12).toString('hex')}`;
}

export function newUuid() {
  return crypto.randomUUID();
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  let n = 0;
  const words = s.trim().split(/\s+/).filter(Boolean);
  for (const w of words) n += 1 + Math.floor(Math.max(0, [...w].length - 1) / 5);
  let punct = 0;
  let cjk = 0;
  let emoji = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0xac00 && cp <= 0xd7af)) cjk++;
    else if (cp >= 0x1f300) emoji++;
    else if (/[\p{P}\p{S}]/u.test(ch)) punct++;
  }
  n += Math.floor(punct / 2) + Math.floor((cjk * 2) / 3) + emoji;
  return n || 1;
}

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function contentToText(content, { allowImages = false } = {}) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const p of content) {
      if (typeof p === 'string') parts.push(p);
      else if (p && typeof p === 'object') {
        if (typeof p.text === 'string') parts.push(p.text);
        else if (typeof p.refusal === 'string') parts.push(p.refusal);
      }
    }
    return parts.join('');
  }
  if (typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

export async function fetchAsDataUri(url, { signal, maxBytes = 10 * 1024 * 1024 } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new InvalidRequestError('Invalid image URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new InvalidRequestError('Only http(s) image URLs or data: URIs are supported');
  }
  const resp = await fetch(parsed, { signal, redirect: 'follow' });
  if (!resp.ok) throw new InvalidRequestError(`Could not download image URL (HTTP ${resp.status})`);
  const mime = (resp.headers.get('content-type') || 'image/png').split(';')[0].trim().toLowerCase();
  if (!mime.startsWith('image/')) throw new InvalidRequestError('Image URL did not return an image');
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length > maxBytes) throw new InvalidRequestError('Image is larger than 10 MB');
  return `data:${mime};base64,${buf.toString('base64')}`;
}

export function dataUriToImageBlock(dataUri) {
  const m = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/s.exec(dataUri);
  if (!m) throw new InvalidRequestError('Image must be a base64 data: URI');
  const mimeType = (m[1] || 'image/png').toLowerCase();
  return { type: 'image', mimeType, image: `data:${mimeType};base64,${m[2]}` };
}

export function redact(text, max = 160) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}
