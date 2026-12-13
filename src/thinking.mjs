// An earlier assistant turn's thinking, in the shape Mistral accepts.
//
// api.mistral.ai validates chat bodies strictly: an unknown message field
// turns the whole request away as 422 extra_forbidden, and a text part that
// is not exactly { type: "text", text } answers 422 string_type. Most clients
// hand a prior thinking turn back as `reasoning_content`, `reasoning` or
// `reasoning_details`, replay reply parts with a foreign shape, and attach
// their own metadata. This module puts every message in the shape Mistral
// accepts and leaves a compliant body byte-for-byte untouched.

export const THINKING_FIELDS = ['reasoning_content', 'reasoning', 'reasoning_details']

// Fields Mistral accepts on chat messages; client-private metadata (a relay's
// startsNewUserRequest/conversationRequestId, cache_control, annotations)
// turns the whole request away as 422 extra_forbidden if left on the wire.
export const MISTRAL_MESSAGE_FIELDS = new Set([
  'role',
  'content',
  'name',
  'prefix',
  'tool_calls',
  'tool_call_id',
])

// Content-part spellings that carry plain text, and the keys that mark a part
// as media. A relayed client replays reply parts with no "type", as
// "output_text", or with annotations/logprobs attached; Mistral only accepts
// { type: "text", text: "..." } there and answers 422 string_type otherwise.
const TEXT_PART_TYPES = new Set(['text', 'output_text', 'input_text'])
const MEDIA_PART_KEYS = ['image_url', 'input_audio', 'file', 'video_url', 'thinking']

/** The thinking a message carries in one of THINKING_FIELDS. */
export function thinkingText(message) {
  for (const field of THINKING_FIELDS.slice(0, 2)) {
    const value = message[field]
    if (typeof value === 'string' && value !== '') return value
  }
  const details = message.reasoning_details
  if (!Array.isArray(details)) return ''
  let out = ''
  for (const detail of details) {
    if (!detail || typeof detail !== 'object') continue
    if (typeof detail.text === 'string' && detail.text !== '') out += detail.text
    else if (typeof detail.summary === 'string') out += detail.summary
  }
  return out
}

function normalizeContentParts(message) {
  const parts = message.content
  if (!Array.isArray(parts) || parts.length === 0) return false
  let changed = false
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue
    if (typeof part.text !== 'string') continue
    if (part.type !== undefined && !TEXT_PART_TYPES.has(part.type)) continue
    let media = false
    for (const key of MEDIA_PART_KEYS) {
      if (part[key] !== undefined) {
        media = true
        break
      }
    }
    if (media) continue
    if (part.type === 'text' && part.annotations === undefined && part.logprobs === undefined) continue
    parts[index] = { type: 'text', text: part.text }
    changed = true
  }
  return changed
}

/**
 * Put one message in the shape Mistral accepts — normalize its text parts,
 * map a "developer" role to "system", drop unknown message fields, then move
 * any thinking into the typed part. Returns whether the message changed; a
 * message with nothing to adjust keeps its bytes. A prefill (`prefix: true`)
 * keeps its content: only the unknown field is dropped.
 */
export function asMistralMessage(message) {
  let changed = false
  if (message.role === 'developer') {
    message.role = 'system'
    changed = true
  }
  if (normalizeContentParts(message)) changed = true
  for (const field of Object.keys(message)) {
    if (!MISTRAL_MESSAGE_FIELDS.has(field) && !THINKING_FIELDS.includes(field)) {
      delete message[field]
      changed = true
    }
  }
  if (!THINKING_FIELDS.some((field) => field in message)) return changed
  const think = thinkingText(message)
  for (const field of THINKING_FIELDS) delete message[field]
  if (think === '' || message.role !== 'assistant' || message.prefix === true) return true
  const part = { type: 'thinking', thinking: [{ type: 'text', text: think }] }
  const content = message.content
  if (typeof content === 'string') {
    message.content = content === '' ? [part] : [part, { type: 'text', text: content }]
  } else if (Array.isArray(content)) {
    message.content = [part, ...content]
  } else {
    message.content = [part]
  }
  return true
}

function transformString(body) {
  let request
  try {
    request = JSON.parse(body)
  } catch {
    return body
  }
  if (!request || typeof request !== 'object' || !Array.isArray(request.messages)) return body
  let changed = false
  if ('max_completion_tokens' in request) {
    if (request.max_tokens === undefined && request.max_completion_tokens !== undefined) {
      request.max_tokens = request.max_completion_tokens
    }
    delete request.max_completion_tokens
    changed = true
  }
  for (const message of request.messages) {
    if (message && typeof message === 'object' && asMistralMessage(message)) changed = true
  }
  return changed ? JSON.stringify(request) : body
}

/**
 * A chat request body with every message's thinking in the shape Mistral
 * takes. Accepts a string, Uint8Array/Buffer or ArrayBuffer; anything else
 * passes through. A body with nothing to move comes back as the same value
 * (same bytes, same identity).
 */
export function mistralBody(body) {
  if (typeof body === 'string') return transformString(body)
  if (body instanceof Uint8Array) {
    const text = new TextDecoder().decode(body)
    const out = transformString(text)
    return out === text ? body : new TextEncoder().encode(out)
  }
  if (body instanceof ArrayBuffer) {
    const text = new TextDecoder().decode(new Uint8Array(body))
    const out = transformString(text)
    return out === text ? body : new TextEncoder().encode(out).buffer
  }
  return body
}
