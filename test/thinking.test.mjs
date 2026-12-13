import test from 'node:test'
import assert from 'node:assert/strict'

import { asMistralMessage, mistralBody, thinkingText } from '../src/thinking.mjs'

test('reasoning_content becomes the typed thinking part ahead of the text', () => {
  const body = JSON.stringify({
    model: 'deepseek-v4-1-flash-1017',
    messages: [
      { role: 'user', content: 'Is 91 prime?' },
      { role: 'assistant', content: '91 = 7 x 13.', reasoning_content: '7*13=91.' },
      { role: 'user', content: 'And 97?' },
    ],
  })
  const out = JSON.parse(mistralBody(body))
  assert.deepEqual(out.messages[0], { role: 'user', content: 'Is 91 prime?' })
  assert.deepEqual(out.messages[2], { role: 'user', content: 'And 97?' })
  assert.deepEqual(out.messages[1], {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: [{ type: 'text', text: '7*13=91.' }] },
      { type: 'text', text: '91 = 7 x 13.' },
    ],
  })
  assert.equal(out.messages[1].reasoning_content, undefined)
})

test('reasoning_details are merged and reasoning is accepted', () => {
  const body = JSON.stringify({
    model: 'm',
    messages: [
      { role: 'assistant', content: 'ok', reasoning_details: [{ type: 'reasoning.text', text: 'a' }, { summary: 'b' }] },
      { role: 'assistant', content: 'ok', reasoning: 'r' },
    ],
  })
  const out = JSON.parse(mistralBody(body))
  assert.deepEqual(out.messages[0].content, [
    { type: 'thinking', thinking: [{ type: 'text', text: 'ab' }] },
    { type: 'text', text: 'ok' },
  ])
  assert.deepEqual(out.messages[1].content, [
    { type: 'thinking', thinking: [{ type: 'text', text: 'r' }] },
    { type: 'text', text: 'ok' },
  ])
  assert.equal(thinkingText({ reasoning_details: [{ text: 'a' }, { summary: 'b' }] }), 'ab')
})

test('a tool-call turn keeps its calls and gets the thinking part alone', () => {
  const calls = [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }]
  const body = JSON.stringify({
    model: 'm',
    messages: [
      { role: 'assistant', content: null, tool_calls: calls, reasoning_content: 'Let me read it.' },
    ],
  })
  const out = JSON.parse(mistralBody(body))
  assert.deepEqual(out.messages[0], {
    role: 'assistant',
    content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'Let me read it.' }] }],
    tool_calls: calls,
  })
})

test('a prefix turn only loses the field, never gains a thinking part', () => {
  const body = JSON.stringify({
    model: 'm',
    messages: [{ role: 'assistant', content: 'The answer is', prefix: true, reasoning_content: 'think' }],
  })
  assert.deepEqual(JSON.parse(mistralBody(body)).messages[0], {
    role: 'assistant',
    content: 'The answer is',
    prefix: true,
  })
  const message = { role: 'assistant', content: 'x', prefix: true, reasoning_content: 'think' }
  assert.equal(asMistralMessage(message), true)
  assert.equal(message.content, 'x')
})

test('a non-assistant message drops the field and keeps its content', () => {
  const body = JSON.stringify({
    model: 'm',
    messages: [{ role: 'user', content: 'hi', reasoning: 'not a turn' }],
  })
  assert.deepEqual(JSON.parse(mistralBody(body)).messages[0], { role: 'user', content: 'hi' })
})

test('a body with nothing to move comes back byte for byte', () => {
  const plain = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(mistralBody(plain), plain)
  const embeddings = JSON.stringify({ model: 'm', input: ['reasoning'] })
  assert.equal(mistralBody(embeddings), embeddings)
  assert.equal(mistralBody('not json at all, reasoning'), 'not json at all, reasoning')
  assert.equal(mistralBody(undefined), undefined)
  const bytes = new TextEncoder().encode(plain)
  assert.equal(mistralBody(bytes), bytes)
  const buffer = new TextEncoder().encode(plain).buffer
  assert.equal(mistralBody(buffer), buffer)
})

test('a Uint8Array body is transformed and re-encoded', () => {
  const body = new TextEncoder().encode(JSON.stringify({
    model: 'm',
    messages: [{ role: 'assistant', content: 'hi', reasoning_content: 'why' }],
  }))
  const out = mistralBody(body)
  assert.ok(out instanceof Uint8Array)
  assert.notEqual(out, body)
  const parsed = JSON.parse(new TextDecoder().decode(out))
  assert.deepEqual(parsed.messages[0].content[0], { type: 'thinking', thinking: [{ type: 'text', text: 'why' }] })
})

test('a text part without a type is rewritten to the shape Mistral accepts', () => {
  const body = JSON.stringify({
    model: 'm',
    messages: [
      { role: 'assistant', content: [{ text: '91 = 7 x 13.', annotations: [] }] },
    ],
  })
  const out = JSON.parse(mistralBody(body))
  assert.deepEqual(out.messages[0].content, [{ type: 'text', text: '91 = 7 x 13.' }])
})

test('output_text and input_text parts are rewritten as plain text', () => {
  const body = JSON.stringify({
    model: 'm',
    messages: [
      { role: 'assistant', content: [{ type: 'output_text', text: 'ok', logprobs: [] }] },
      { role: 'user', content: [{ type: 'input_text', text: 'hi', annotations: [{ id: 'a' }] }] },
    ],
  })
  const out = JSON.parse(mistralBody(body))
  assert.deepEqual(out.messages[0].content, [{ type: 'text', text: 'ok' }])
  assert.deepEqual(out.messages[1].content, [{ type: 'text', text: 'hi' }])
})

test('media parts and unknown part types are left alone', () => {
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,xx' } }
  const body = JSON.stringify({
    model: 'm',
    messages: [{ role: 'user', content: [image, { type: 'custom', text: 'odd' }] }],
  })
  const out = JSON.parse(mistralBody(body))
  assert.deepEqual(out.messages[0].content, [image, { type: 'custom', text: 'odd' }])
})

test('client-private message metadata is dropped', () => {
  const body = JSON.stringify({
    model: 'm',
    messages: [{
      role: 'user',
      content: 'hi',
      startsNewUserRequest: true,
      conversationRequestId: 'req-1',
      cache_control: { type: 'ephemeral' },
      annotations: [],
    }],
  })
  const out = JSON.parse(mistralBody(body))
  assert.deepEqual(out.messages[0], { role: 'user', content: 'hi' })
})

test('a developer message becomes a system message', () => {
  const body = JSON.stringify({
    model: 'm',
    messages: [{ role: 'developer', content: 'be terse' }],
  })
  const out = JSON.parse(mistralBody(body))
  assert.deepEqual(out.messages[0], { role: 'system', content: 'be terse' })
})

test('max_completion_tokens is renamed when max_tokens is absent', () => {
  const body = JSON.stringify({
    model: 'm',
    max_completion_tokens: 128,
    messages: [{ role: 'user', content: 'hi' }],
  })
  const out = JSON.parse(mistralBody(body))
  assert.equal(out.max_tokens, 128)
  assert.equal(out.max_completion_tokens, undefined)
  const kept = JSON.stringify({
    model: 'm',
    max_tokens: 64,
    max_completion_tokens: 128,
    messages: [{ role: 'user', content: 'hi' }],
  })
  const outKept = JSON.parse(mistralBody(kept))
  assert.equal(outKept.max_tokens, 64)
  assert.equal(outKept.max_completion_tokens, undefined)
})

test('a compliant body comes back as the same value untouched', () => {
  const compliant = JSON.stringify({
    model: 'm',
    messages: [
      { role: 'system', content: 'be terse' },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }], name: 'read' },
      { role: 'tool', content: 'ok', tool_call_id: 'call_1' },
    ],
  })
  assert.equal(mistralBody(compliant), compliant)
  const message = { role: 'user', content: 'plain' }
  assert.equal(asMistralMessage(message), false)
  assert.deepEqual(message, { role: 'user', content: 'plain' })
})
