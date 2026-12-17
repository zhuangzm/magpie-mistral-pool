// Chat Completions <-> ACP prompt/stream translation. No vendor fingerprint
// is written; the request is turned into the same text an ACP client sends.

import { createHash } from 'node:crypto'
import { vibeGroupName } from './config.mjs'

const EMPTY_INPUT = 'Continue the task from the latest tool results above.'
// A cold replay is rebuilt from scratch, so its size is capped here. The Vibe
// surface models take a 1M-token context, so 4 MiB of transcript is well inside
// it. A 1 MiB cap used to refuse ordinary long sessions, and under engine
// "auto" that refusal was mistaken for a spent pool and billed the API credits.
export const DEFAULT_MAX_REPLAY_BYTES = 4 * 1024 * 1024

// Inline base64 images ride in the same JSON-RPC frame as the text, so they
// need their own ceiling. 20 images and 8 MiB of base64 keep the whole prompt
// at 12 MiB + 64 KiB: enough for a normal multi-screenshot turn, small enough
// that the child parses it comfortably.
export const DEFAULT_MAX_IMAGES = 20
export const DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024

/**
 * A positive byte or count budget, or the fallback. A naive numeric read would
 * turn a limit off by accident: Number('') and Number(null) are both 0.
 * Infinity is the only accepted way to ask for no limit.
 */
export function positiveBudget(value, fallback) {
  if (value === Infinity || value === 'Infinity') return Infinity
  if (typeof value !== 'number' && typeof value !== 'string') return fallback
  const number = typeof value === 'number' ? value : Number(value.trim())
  if (!Number.isFinite(number) || number <= 0) return fallback
  return number
}

// A cold replay is capped in bytes, and the cap has to track the window: a
// 4 MiB transcript is well inside a 1M-token model but would refuse the long
// sessions a wider window invites. The linear rule keeps today's two known
// sizes byte-for-byte (262K and 1M both land on the 4 MiB floor) and only
// pays out when a window is larger. An explicit maxReplayBytes still wins,
// but 12 MiB is the ceiling: past that a replay stops being a replay.
export const MAX_REPLAY_BYTES_CEILING = 12 * 1024 * 1024
const SCALED_REPLAY_CEILING = 8 * 1024 * 1024

/**
 * The replay budget for one model window. Explicit configuration wins (and is
 * capped); otherwise bytes scale with the context at 4x tokens, floored at the
 * historical 4 MiB and ceilinged at 8 MiB so a wider window cannot push the
 * child past its own compaction point.
 */
export function replayBudgetOf(maxContextLength, explicit) {
  const configured = positiveBudget(explicit, 0)
  if (configured > 0) return Math.min(MAX_REPLAY_BYTES_CEILING, configured)
  const context = Number(maxContextLength)
  if (!Number.isFinite(context) || context <= 0) return DEFAULT_MAX_REPLAY_BYTES
  return Math.min(SCALED_REPLAY_CEILING, Math.max(DEFAULT_MAX_REPLAY_BYTES, context * 4))
}

export function decodeBody(body) {
  if (body === undefined || body === null) return ''
  if (typeof body === 'string') return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  return String(body)
}

// ACP has no wire field for OpenAI's tool_choice, so it is forwarded as a
// prompt-level instruction block: best effort, never a protocol guarantee.
export function normalizeToolChoice(value) {
  if (typeof value === 'string') {
    const mode = value.trim().toLowerCase()
    if (mode === 'none' || mode === 'required') return { mode }
    return undefined
  }
  if (value && typeof value === 'object') {
    const name = typeof value?.function?.name === 'string'
      ? value.function.name.trim()
      : (typeof value?.name === 'string' ? value.name.trim() : '')
    if (name) return { mode: 'tool', name }
  }
  return undefined
}

export function parseChatBody(body) {
  const raw = typeof body === 'string' ? body : decodeBody(body)
  const parsed = JSON.parse(raw)
  return {
    model: String(parsed?.model || ''),
    messages: Array.isArray(parsed?.messages) ? parsed.messages : [],
    tools: normalizeTools(parsed?.tools),
    toolChoice: normalizeToolChoice(parsed?.tool_choice),
    stream: parsed?.stream === true,
    effort: parsed?.reasoning_effort ?? parsed?.reasoning?.effort,
    temperature: Number.isFinite(Number(parsed?.temperature)) ? Number(parsed.temperature) : undefined,
    maxTokens: Number.isFinite(Number(parsed?.max_tokens)) ? Number(parsed.max_tokens) : undefined,
  }
}

export function normalizeTools(tools) {
  if (!Array.isArray(tools)) return []
  const out = []
  for (const tool of tools) {
    const fn = tool?.type === 'custom' && tool.custom ? tool.custom : tool?.type === 'function' ? tool.function : tool
    const name = typeof fn?.name === 'string' ? fn.name.trim() : ''
    if (!name) continue
    out.push({
      name,
      description: String(fn?.description ?? ''),
      parameters: normalizeSchema(fn?.parameters ?? fn?.input_schema ?? fn?.inputSchema),
    })
  }
  return out
}

function normalizeSchema(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { type: 'object', properties: {} }
  }
  return {
    ...value,
    type: 'object',
    properties: value.properties && typeof value.properties === 'object' && !Array.isArray(value.properties)
      ? value.properties
      : {},
  }
}

export function textOf(content) {
  if (content === null || content === undefined) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part
      if (part?.type === 'text') return String(part.text ?? '')
      if (part?.type === 'image' || part?.type === 'image_url') return '[image]'
      return ''
    }).join('')
  }
  try {
    return JSON.stringify(content)
  } catch {
    return String(content)
  }
}

export function imageParts(content) {
  if (!Array.isArray(content)) return []
  const out = []
  for (const part of content) {
    if (part?.type !== 'image' && part?.type !== 'image_url') continue
    const url = typeof part?.image_url === 'string' ? part.image_url : (part?.image_url?.url ?? part?.url ?? '')
    const match = /^data:([^;,]+);base64,(.+)$/is.exec(String(url))
    if (match) out.push({ type: 'image', mimeType: match[1], data: match[2] })
  }
  return out
}

export function promptImages(messages) {
  const out = []
  for (const message of messages ?? []) {
    if (message?.role === 'user' || message?.role === 'tool') out.push(...imageParts(message.content))
  }
  return out
}

export function splitSystem(messages) {
  const system = []
  let index = 0
  while (index < messages.length && (messages[index]?.role === 'system' || messages[index]?.role === 'developer')) {
    const message = messages[index]
    const text = textOf(message.content).trim()
    if (text) system.push(message.role === 'developer' ? `<harness_notice>\n${text}\n</harness_notice>` : text)
    index += 1
  }
  return { system: system.join('\n\n'), messages: messages.slice(index) }
}

export function trailingSplit(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return { history: [], input: [] }
  let cut = messages.length - 1
  while (cut > 0 && messages[cut]?.role === 'tool' && messages[cut - 1]?.role === 'tool') cut -= 1
  return { history: messages.slice(0, cut), input: messages.slice(cut) }
}

export function digestMessage(message) {
  return createHash('sha256').update(JSON.stringify({
    role: message?.role,
    content: message?.content,
    tool_call_id: message?.tool_call_id,
    tool_calls: message?.tool_calls,
  })).digest('hex')
}

export function historyPrefixIntact(known, messages) {
  if (!Array.isArray(known) || known.length > messages.length) return false
  for (let i = 0; i < known.length; i += 1) {
    if (digestMessage(messages[i]) !== known[i]) return false
  }
  return true
}

export function renderMessage(message) {
  if (!message) return ''
  const text = textOf(message.content)
  if (message.role === 'user') return text ? `<user>\n${text}\n</user>` : ''
  if (message.role === 'assistant') {
    const parts = []
    if (text) parts.push(`<assistant>\n${text}\n</assistant>`)
    for (const call of message.tool_calls ?? []) {
      const name = call?.function?.name ?? ''
      const args = call?.function?.arguments ?? '{}'
      parts.push(`<tool_call id="${call?.id ?? ''}" name="${name}">\n${args}\n</tool_call>`)
    }
    return parts.join('\n\n')
  }
  if (message.role === 'tool') {
    const error = message.is_error === true || message.isError === true ? ' error="true"' : ''
    return `<tool_result id="${message.tool_call_id ?? ''}"${error}>\n${text}\n</tool_result>`
  }
  if (message.role === 'developer') return text ? `<harness_notice>\n${text}\n</harness_notice>` : ''
  if (message.role === 'system') return text ? `<system_update>\n${text}\n</system_update>` : ''
  return ''
}

export function renderTranscript(messages) {
  return messages.map((message) => renderMessage(message)).filter(Boolean).join('\n\n')
}

function programmaticNames(tools) {
  const names = [...new Set(tools.map((tool) => String(tool.name)))].sort()
  const normalize = (value) => {
    let next = String(value || '').replace(/[^A-Za-z0-9_$]/g, '_') || '_'
    if (/^[0-9]/.test(next)) next = `_${next}`
    return next
  }
  const counts = new Map()
  for (const name of names) counts.set(normalize(name), (counts.get(normalize(name)) ?? 0) + 1)
  const used = new Set()
  const out = new Map()
  for (const name of names) {
    const candidate = normalize(name)
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) && name === candidate && !used.has(name)) {
      out.set(name, name)
      used.add(name)
      continue
    }
    const base = counts.get(candidate) === 1 && !used.has(candidate) ? candidate : `${candidate}_${createHash('sha256').update(name).digest('hex').slice(0, 8)}`
    let next = base
    let suffix = 2
    while (used.has(next)) next = `${base}_${suffix++}`
    out.set(name, next)
    used.add(next)
  }
  return out
}

export function formatToolCatalog(tools, serverName) {
  if (tools.length === 0) return ''
  const group = vibeGroupName(serverName)
  const names = programmaticNames(tools)
  const lines = [
    '<magpie_tools>',
    `Call client tools with \`run_typescript\` under \`tools.${group}.<name>(args)\`.`,
  ]
  for (const tool of tools) {
    const properties = tool.parameters?.properties && typeof tool.parameters.properties === 'object'
      ? Object.keys(tool.parameters.properties)
      : []
    const required = new Set(Array.isArray(tool.parameters?.required) ? tool.parameters.required : [])
    const params = properties.slice(0, 12).map((name) => `${name}${required.has(name) ? '*' : ''}`).join(', ')
    const description = String(tool.description || '').replace(/\s+/g, ' ').trim().slice(0, 160)
    lines.push(`- tools.${group}.${names.get(tool.name) ?? tool.name}(${params})${description ? ` — ${description}` : ''}`)
  }
  lines.push('</magpie_tools>')
  return lines.join('\n')
}

// The instruction is appended at the very end of the prompt, where the model
// weighs it against the tool catalog it just read. required with an empty tool
// list would be self-contradictory, so it stays silent instead.
export function formatToolChoice(toolChoice, { tools = [], serverName } = {}) {
  if (!toolChoice) return ''
  const group = vibeGroupName(serverName)
  if (toolChoice.mode === 'none') {
    return '<magpie_tool_choice>\nDo not call any tools for this turn. Answer directly in text.\n</magpie_tool_choice>'
  }
  if (toolChoice.mode === 'required') {
    if (tools.length === 0) return ''
    return `<magpie_tool_choice>\nYou must call at least one client tool for this turn via \`run_typescript\` (await tools.${group}.<name>(args)).\n</magpie_tool_choice>`
  }
  if (toolChoice.mode === 'tool' && toolChoice.name) {
    const names = programmaticNames(tools)
    const fallback = String(toolChoice.name).replace(/[^A-Za-z0-9_$]/g, '_') || '_'
    const fnName = names.get(toolChoice.name) ?? (/^[0-9]/.test(fallback) ? `_${fallback}` : fallback)
    return `<magpie_tool_choice>\nYou must call the client tool \`${toolChoice.name}\` for this turn via \`run_typescript\` using \`await tools.${group}.${fnName}(args)\`.\n</magpie_tool_choice>`
  }
  return ''
}

export function buildReplayText({
  system,
  tools,
  serverName,
  history,
  input,
  toolChoice,
  maxBytes = DEFAULT_MAX_REPLAY_BYTES,
}) {
  const context = [
    '<magpie_context>',
    'You are the model backend of a Magpie session. Magpie owns the conversation, tools, and permissions.',
    tools.length > 0
      ? `Execute client tools inside \`run_typescript\` via \`tools.${vibeGroupName(serverName)}.<name>(args)\`. Built-in local Vibe tools are denied.`
      : 'No tools are provided for this request. Answer directly without calling tools.',
    '</magpie_context>',
  ].join('\n')
  const catalog = formatToolCatalog(tools, serverName)
  const header = `${context}${catalog ? `\n\n${catalog}` : ''}${system ? `\n\n<magpie_system>\n${system}\n</magpie_system>` : ''}`
  const historyText = renderTranscript(history)
  const inputText = renderTranscript(input) || `<user>\n${EMPTY_INPUT}\n</user>`
  const choiceText = formatToolChoice(toolChoice, { tools, serverName })
  if (historyText && Buffer.byteLength(historyText, 'utf8') > maxBytes) {
    throw replayOverflowError('history', maxBytes)
  }
  const combined = [
    header,
    historyText ? `<magpie_history>\n${historyText}\n</magpie_history>` : '',
    `<magpie_input>\n${inputText}\n</magpie_input>`,
    choiceText,
  ].filter(Boolean).join('\n\n')
  if (Buffer.byteLength(combined, 'utf8') > maxBytes + 64 * 1024) {
    throw replayOverflowError('replay', maxBytes + 64 * 1024)
  }
  return combined
}

// A truncated replay strands the model mid-transcript with no way for the
// client to know; refuse loudly so the client can compact and retry instead.
function replayOverflowError(part, budget) {
  const error = new Error(`The ${part} transcript exceeds the ${budget}-byte replay budget; refusing to send a silently truncated prompt`)
  error.code = 'REPLAY_OVERFLOW'
  error.status = 413
  return error
}

// Dropping images silently would leave the model answering a different
// question than the client asked. Refuse with a 413 so the gateway can strip
// history images and retry, and keep the failure local: a plugin-side budget
// must never look like a spent allowance to the router.
function imageBudgetError(message) {
  const error = new Error(message)
  error.code = 'IMAGE_BUDGET_EXCEEDED'
  error.status = 413
  return error
}

export function checkImageBudget(images, {
  maxImages = DEFAULT_MAX_IMAGES,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  textBytes = 0,
  maxTotalBytes = DEFAULT_MAX_REPLAY_BYTES + maxImageBytes + 64 * 1024,
} = {}) {
  if (!Array.isArray(images) || images.length === 0) return 0
  if (images.length > maxImages) {
    throw imageBudgetError(`The request carries ${images.length} inline images, above the ${maxImages}-image budget; refusing to send a partially stripped prompt`)
  }
  let imageBytes = 0
  for (const image of images) imageBytes += Buffer.byteLength(String(image?.data ?? ''), 'utf8')
  if (imageBytes > maxImageBytes) {
    throw imageBudgetError(`The request carries ${imageBytes} bytes of inline images, above the ${maxImageBytes}-byte image budget; refusing to send a partially stripped prompt`)
  }
  const total = textBytes + imageBytes
  if (total > maxTotalBytes) {
    throw imageBudgetError(`The request carries ${total} bytes (${textBytes} text + ${imageBytes} images), above the ${maxTotalBytes}-byte prompt budget; refusing to send a partially stripped prompt`)
  }
  return imageBytes
}

export function toPromptBlocks(messages, {
  supportsImages = true,
  maxBytes = DEFAULT_MAX_REPLAY_BYTES,
  maxImages = DEFAULT_MAX_IMAGES,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  maxTotalBytes = maxBytes + maxImageBytes + 64 * 1024,
  toolChoice,
  tools = [],
  serverName,
} = {}) {
  const blocks = []
  const images = []
  let used = 0
  for (const message of messages) {
    const rendered = renderMessage(message)
    if (rendered) {
      const bytes = Buffer.byteLength(rendered, 'utf8')
      if (bytes > maxBytes - used) throw replayOverflowError('input', maxBytes)
      blocks.push({ type: 'text', text: rendered })
      used += bytes
    }
    if (supportsImages && (message?.role === 'user' || message?.role === 'tool')) {
      for (const image of imageParts(message.content)) {
        images.push(image)
        blocks.push(image)
      }
    }
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: `<user>\n${EMPTY_INPUT}\n</user>` })
  const choiceText = formatToolChoice(toolChoice, { tools, serverName })
  if (choiceText) {
    const bytes = Buffer.byteLength(choiceText, 'utf8')
    if (bytes > maxBytes - used) throw replayOverflowError('input', maxBytes)
    blocks.push({ type: 'text', text: choiceText })
    used += bytes
  }
  checkImageBudget(images, { maxImages, maxImageBytes, textBytes: used, maxTotalBytes })
  return blocks
}

export function sse(value) {
  return `data: ${JSON.stringify(value)}\n\n`
}

export function chunk({ id, model, delta, finishReason = null, usage }) {
  const value = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
  if (usage) value.usage = usage
  return value
}

export function usageOf(acpUsage) {
  if (!acpUsage) return undefined
  const prompt = Number(acpUsage.inputTokens ?? acpUsage.promptTokens ?? 0) || 0
  const completion = Number(acpUsage.outputTokens ?? acpUsage.completionTokens ?? 0) || 0
  const cached = Number(acpUsage.cachedReadTokens ?? acpUsage.cachedTokens ?? 0) || 0
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: Math.min(cached, prompt) } } : {}),
  }
}

export function completion({ id, model, text, reasoning, toolCalls, finishReason, usage }) {
  const message = { role: 'assistant', content: text || null }
  if (reasoning) message.reasoning_content = reasoning
  if (toolCalls?.length) {
    message.tool_calls = toolCalls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.argumentsJson },
    }))
  }
  return {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  }
}
