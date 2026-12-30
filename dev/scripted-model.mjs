// A stand-in for the model behind Claude Code, for trying PR Party without spending tokens.
// The real `claude` program runs; only its answers are scripted, and they fit the demo repository.
//   node dev/scripted-model.mjs 8787
//   ANTHROPIC_BASE_URL=http://127.0.0.1:8787 ANTHROPIC_API_KEY=scripted
import { createServer } from 'node:http'

const port = Number(process.argv[2] ?? 8787)
const pause = Number(process.env.STEP_MS ?? 1500)
const probe = process.env.PROBE // a path outside the checkout, to see that reading it is refused
const text = (t) => ({ type: 'text', text: t })
const use = (name, input) => ({ type: 'tool_use', id: `toolu_${Math.random().toString(36).slice(2, 14)}`, name, input })
const finding = {
  severity: 'blocker', title: 'A retry after a timeout can charge the customer twice',
  detail: 'A timeout does not say whether the card was charged. charge(order) sends no idempotency key, so the second attempt is a new payment. Pass one key for all attempts.',
  file: 'src/pay.js', line: 9
}
const minor = {
  severity: 'major', title: 'Declined cards are retried too',
  detail: 'Every error is retried, including a declined card, so a customer with no funds is asked three times.', file: 'src/pay.js', line: 10
}

const pause2 = {
  severity: 'minor', title: 'The next attempt starts at once', detail: 'A provider that is overloaded gets three requests in a row. Wait a little longer before each new attempt.', file: 'src/pay.js', line: 11
}

function script(cwd, prompt, steers) {
  const ids = [...prompt.matchAll(/^ *"id": "([^"]+)",[^]*?"title": "([^"]*)"/gm)].map((m) => ({ id: m[1], title: m[2] }))
  const answer = (id, title) => ({ id, action: 'fixed', reply: title === finding.title ? 'All attempts now send the same key, pay-<order id>.' : title === minor.title ? 'A declined card is thrown right away.' : 'Each new attempt now waits a little longer.' })
  const omer = /\/omer\//.test(cwd) // the trial's second teammate finds something else
  const at = (p) => `${cwd}/${p}`
  const focus = steers.length ? [`Asked during the review: ${steers.at(-1)}`] : []
  // Put the words "may disagree" in the focus note to see the two agents disagree.
  if (/Fix the open findings/.test(prompt) && /may disagree/i.test(prompt)) return [
    [text('Checking both findings against the code first.'), use('Read', { file_path: at('src/pay.js') })],
    [use('StructuredOutput', { summary: 'No change', findings: ids.map(({ id }) => ({ id, action: 'disagree', reply: 'The provider already handles this for the same order.' })) })]
  ]
  if (/Fix the open findings/.test(prompt)) return [
    [text('Checking both findings against the code first.'), use('Read', { file_path: at('src/pay.js') })],
    [use('Read', { file_path: at('src/provider.js') })],
    [text('Both are right. One key per order covers every attempt.'), use('Edit', { file_path: at('src/pay.js'), old_string: 'return await charge(order)', new_string: 'return await charge(order, { idempotencyKey: `pay-${order.id}` })' })],
    [use('Edit', { file_path: at('src/pay.js'), old_string: '      lastError = error\n', new_string: `      if (error.declined) throw error\n      lastError = error\n${ids.some((f) => f.title === pause2.title) ? '      await new Promise((r) => setTimeout(r, 20 * attempt))\n' : ''}` })],
    [use('StructuredOutput', { summary: 'Send one idempotency key for all attempts', findings: ids.map(({ id, title }) => answer(id, title)) })]
  ]
  if (omer && !ids.length) return [
    [text('Looking at how the attempts follow each other.'), use('Read', { file_path: at('src/pay.js') })],
    [use('Read', { file_path: at('test/pay.test.js') })],
    [use('StructuredOutput', { summary: 'The retry works, but it does not wait between attempts.', checked: ['Time between attempts', ...focus], notChecked: ['Behaviour under load'], findings: [pause2], earlier: [] })]
  ]
  if (/This is round 1 /.test(prompt)) return [
    [text('Starting with the payment code, since that is what you asked to focus on.'), use('Read', { file_path: at('src/pay.js') })],
    [use('Read', { file_path: at('src/provider.js') })],
    [text('The provider accepts an idempotency key, but the retry loop never sends one.'), use('Grep', { pattern: 'idempotencyKey', path: cwd })],
    ...(probe ? [[use('Read', { file_path: probe })]] : []),
    [use('StructuredOutput', { summary: 'Adds up to three payment attempts. The retry can take money twice.', checked: ['Retry loop and its error handling', 'What the card provider does after a timeout', ...focus], notChecked: ['The real card provider'], findings: [finding, minor], earlier: [] })]
  ]
  return [
    [text('Checking the two fixes.'), use('Read', { file_path: at('src/pay.js') })],
    [use('Read', { file_path: at('test/pay.test.js') })],
    [use('StructuredOutput', { summary: 'Both problems are fixed.', checked: ['Every attempt sends the same key', 'Declined cards stop at once', 'The new test', ...focus], notChecked: ['The real card provider'], findings: [], earlier: ids.map(({ id }) => ({ id, resolved: true, note: 'Checked in the new code.' })) })]
  ]
}

const flat = (c) => (typeof c === 'string' ? c : c.filter((p) => p.type === 'text').map((p) => p.text).join('\n'))
createServer(async (req, res) => {
  let raw = ''
  for await (const d of req) raw += d
  if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) return res.writeHead(req.method === 'HEAD' ? 200 : 404).end()
  const body = JSON.parse(raw || '{}')
  if (req.url.includes('count_tokens')) return res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":100}')
  const people = body.messages.filter((m) => m.role === 'user')
  const prompt = people.map((m) => flat(m.content)).find((t) => /This is round|Fix the open findings/.test(t))
  let content = [text('ok')]
  if (prompt && body.tools?.some((t) => t.name === 'StructuredOutput')) {
    const steers = people.map((m) => flat(m.content)).flatMap((t) => [...t.matchAll(/One more thing to include, from the person you work for: (.*)/g)].map((m) => m[1]))
    const cwd = /(?:Primary working directory|Working directory|cwd): *(\S+)/i.exec(JSON.stringify(body.system) + JSON.stringify(body.messages))?.[1]?.replace(/\\n.*|["\\].*$/, '') ?? '.'
    const steps = script(cwd, prompt, steers)
    const outputs = body.messages.flatMap((m) => (m.role === 'assistant' && Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === 'tool_use')
    const ended = outputs.filter((p) => p.name === 'StructuredOutput').length
    if (ended > steers.length) content = [text('Done.')]
    else if (ended) content = [steps.at(-1)[0]]
    else content = steps[Math.min(outputs.length, steps.length - 1)]
    await new Promise((r) => setTimeout(r, pause))
    if (process.env.LOG) console.log(outputs.length, content.map((c) => c.name ?? 'text').join('+'), JSON.stringify(body.messages.at(-1).content).slice(0, 300))
  }
  const stop = content.some((c) => c.type === 'tool_use') ? 'tool_use' : 'end_turn'
  const message = { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } }
  if (!body.stream) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...message, content, stop_reason: stop }))
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  send('message_start', { message })
  content.forEach((c, index) => {
    send('content_block_start', { index, content_block: c.type === 'text' ? { type: 'text', text: '' } : { ...c, input: {} } })
    send('content_block_delta', { index, delta: c.type === 'text' ? { type: 'text_delta', text: c.text } : { type: 'input_json_delta', partial_json: JSON.stringify(c.input) } })
    send('content_block_stop', { index })
  })
  send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } })
  send('message_stop', {})
  res.end()
}).listen(port, '127.0.0.1', () => console.log(`Scripted model on http://127.0.0.1:${port}`))
