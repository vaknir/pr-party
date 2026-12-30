import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Agent } from '../src/claude.ts'
import { GitCheckouts } from '../src/checkout.ts'
import { DEMO, LocalGitHub } from '../src/demo.ts'
import type { Env } from '../src/exec.ts'
import { listServers, McpClient, SignInNeeded, type Tool } from '../src/mcp.ts'
import { fits, rank, matchTools, McpGitHub, missing, toolArgs } from '../src/mcp-github.ts'
import { Relay } from '../src/relay.ts'

const tool = (name: string, properties: Record<string, object>, required = Object.keys(properties)): Tool => ({ name, inputSchema: { properties, required } })
const str = { type: 'string' }
const int = { type: 'integer' }
// A company server with its own names, one repository field, numbers as text, and no way to edit a comment.
const HOUSE: Tool[] = [
  tool('github_whoami', {}),
  tool('github_search_issues', { q: str, limit: int }, ['q']),
  tool('github_get_pr', { repository: str, pr_number: str }),
  tool('github_list_issue_comments', { repository: str, issue_number: int }),
  tool('github_create_issue_comment', { repository: str, issue_number: int, text: str }),
  tool('github_request_reviewers', { repository: str, pr_number: str, reviewer: str }),
  tool('github_merge_pr', { repository: str, pr_number: str })
]

/** Speaks MCP over HTTP with event streams and a session, in front of the pretend GitHub. */
async function house(hub: LocalGitHub, keep = (body: string) => body) {
  const calls: string[] = []
  const srv = createServer(async (req, res) => {
    let text = ''
    for await (const d of req) text += d
    const m = JSON.parse(text)
    const login = String(req.headers.authorization ?? '').replace('Bearer ', '')
    if (!login) { res.writeHead(401).end(); return }
    if (m.method !== 'initialize' && req.headers['mcp-session-id'] !== 's1') { res.writeHead(400).end(); return }
    if (m.id === undefined) { res.writeHead(202).end(); return }
    const answer = (result: object) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 's1' })
      res.write('data: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\n\n')
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\n\n`)
    }
    if (m.method === 'initialize') return answer({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'house', version: '1' } })
    if (m.method === 'tools/list') return answer({ tools: HOUSE })
    const { name, arguments: a } = m.params
    calls.push(`${login} ${name}`)
    const gh = hub.as(login)
    const ref = { repo: a.repository, number: Number(a.pr_number ?? a.issue_number) }
    const say = (v: unknown) => answer({ content: [{ type: 'text', text: 'Here you go' }, { type: 'text', text: JSON.stringify(v) }] })
    try {
      if (name === 'github_whoami') return say({ data: { username: login } })
      if (name === 'github_search_issues') return say({ data: { results: (await gh.involvingMe()).filter((r) => (r.author === login) === a.q.includes('author:@me')).map((r) => ({ number: r.number, title: r.title, url: r.url, updatedAt: r.updatedAt, author: r.author })) } })
      if (name === 'github_get_pr') { const p = await gh.pull(ref); return say({ data: { title: p.title, body: p.body, url: p.url, state: 'OPEN', author: { login: p.author }, head: { ref: p.headRef, sha: p.headSha, repo: { full_name: p.repo } }, base: { ref: p.baseRef } } }) }
      if (name === 'github_list_issue_comments') return say((await gh.relayComments(ref)).map((c) => ({ databaseId: c.id, body: c.body, user: c.author })))
      if (name === 'github_create_issue_comment') { await gh.createComment(ref, keep(a.text)); return say({ ok: true }) }
      if (name === 'github_request_reviewers') { await gh.requestReview(ref, a.reviewer); return say({ ok: true }) }
    } catch (e) { return answer({ isError: true, content: [{ type: 'text', text: String(e) }] }) }
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`
  const client = (login: string) => new McpClient({ name: 'house', from: 'company', config: { type: 'http', url, headers: login ? { Authorization: 'Bearer ${KEY}' } : {} } }, { KEY: login })
  return { calls, client, close: () => { srv.closeAllConnections(); srv.close() } }
}
async function hubWithPull() {
  const root = await mkdtemp(join(tmpdir(), 'relay-mcp-'))
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } as Env
  const hub = new LocalGitHub(join(root, 'github'), env)
  const ref = await hub.create({ ...DEMO, author: 'nir' })
  // The server names the repository by its web address; Git finds it on this disk.
  Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${hub.origin}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/demo/coffee-shop.git' })
  return { root, env, hub, ref }
}

test('a full round runs through a company server with its own tool names', async () => {
  const { root, env, hub, ref } = await hubWithPull()
  const h = await house(hub)
  const prompts: string[] = []
  const side = async (login: 'nir' | 'dana') => {
    let n = 0
    const agent: Agent = (r) => ({
      steer: () => true, stop: () => {}, done: (async () => {
        prompts.push(r.prompt)
        if (login === 'dana') return { sessionId: 'd', filesRead: [], output: ++n === 1 ? { summary: 's', checked: [], notChecked: [], findings: [{ severity: 'blocker', title: 'Charges twice', detail: 'x', file: 'src/pay.js', line: 9 }] } : { summary: 's', checked: [], notChecked: [], findings: [], earlier: [{ id: 'r1-dana-1', resolved: true, note: '' }] } }
        const f = join(r.cwd, 'src/pay.js')
        await writeFile(f, (await readFile(f, 'utf8')).replace('charge(order)', 'charge(order, { idempotencyKey: order.id })'))
        return { sessionId: 'n', filesRead: [], output: { summary: 'One key', findings: [{ id: 'r1-dana-1', action: 'fixed', reply: 'ok' }] } }
      })()
    })
    const client = h.client(login)
    const kept = new Map<string, unknown>()
    await mkdir(join(root, login))
    return new Relay({
      github: new McpGitHub('house', client, await client.tools()), agent, env: async () => env, trust: async () => {}, notify: () => {}, changed: () => {},
      checkouts: new GitCheckouts(join(root, login), async () => env, async () => null, async () => false),
      store: { get: async (k) => kept.get(k), set: async (k, v) => void kept.set(k, v) },
      settings: async () => ({ team: ['nir', 'dana'], autoStart: true, notifyStart: true, dailyRuns: 20, testCommand: '', model: '', allowUnknownEditor: true })
    })
  }
  try {
    const nir = await side('nir')
    const dana = await side('dana')
    await nir.send(ref, 'dana', 'never charge twice')
    for (let i = 0; i < 4; i++) for (const r of [nir, dana]) { await r.tick(); await r.idle() }
    assert.equal(nir.snapshot().trouble, null)
    const s = nir.snapshot().items[0]!.state!
    assert.deepEqual([s.turn, s.round, s.findings[0]!.status], ['done', 2, 'fixed'])
    assert.match(prompts[0]!, /diff --git a\/src\/pay\.js/)
    assert.match((await hub.as('nir').diff(ref))!, /idempotencyKey/)
    assert.ok(hub.find(ref).comments.some((c) => /Charges twice/.test(c.body) && !c.body.startsWith('<!--')), 'the review is posted as a comment')
    assert.ok(!h.calls.some((c) => c.includes('merge')))
  } finally { h.close() }
})

test('without knowing the last editor, a person starts the agent', async () => {
  const gh = new McpGitHub('house', { call: async () => ({}) }, HOUSE)
  assert.equal(await gh.lastEditor(), null)
})

test('a server that asks for its own sign-in, or drops the hidden part of a comment, says so', async () => {
  const { hub, ref } = await hubWithPull()
  const h = await house(hub, (b) => b.replace(/<!--.*?-->/s, ''))
  try {
    await assert.rejects(h.client('').tools(), SignInNeeded)
    const client = h.client('nir')
    const { merge, newState, renderComment } = await import('../src/state.ts')
    const body = renderComment(merge(newState({ author: 'nir', reviewers: ['dana'], focus: [], now: '2026-01-01T00:00:00.000Z' }), []))
    await assert.rejects(new McpGitHub('house', client, HOUSE).createComment(ref, body), /does not give it back whole/)
  } finally { h.close() }
})

test('missing and unfit tools are named, and a person can choose another', () => {
  const rows = matchTools(HOUSE)
  assert.deepEqual(missing(rows), [])
  assert.deepEqual(rows.filter((r) => r.problem).map((r) => [r.action, r.required]), [['editComment', false], ['review', false], ['checks', false], ['log', false]])
  assert.deepEqual(missing(matchTools(HOUSE.filter((t) => !/whoami|reviewers/.test(t.name)))).map((r) => r.action), ['me', 'requestReview'])
  // A review tool that cannot be held to a comment might approve.
  const approve = tool('create_pull_request_review', { owner: str, repo: str, pull_number: int, body: str, event: { type: 'string', enum: ['APPROVE'] } })
  assert.match(matchTools([approve]).find((r) => r.action === 'review')!.problem!, /without approving/)
  const extra = tool('add_issue_comment', { owner: str, repo: str, issue_number: int, body: str, ticket: str })
  assert.match(matchTools([extra]).find((r) => r.action === 'comment')!.problem!, /"ticket"/)
  const renamed = tool('say_something', { owner: str, repo: str, issue_number: int, body: str })
  assert.equal(matchTools([renamed], { comment: 'say_something' }).find((r) => r.action === 'comment')!.problem, null)
  assert.match(matchTools([HOUSE[0]!], { comment: 'github_whoami' }).find((r) => r.action === 'comment')!.problem!, /no input for the repository/)
})

test('a review through a server is always a comment', () => {
  const t = tool('pull_request_review_write', { method: { type: 'string', enum: ['create', 'delete_pending'] }, owner: str, repo: str, pullNumber: { type: 'number' }, body: str, event: { type: 'string', enum: ['APPROVE', 'COMMENT'] } })
  assert.deepEqual(toolArgs(t, 'review', { ref: { repo: 'a/b', number: 3 }, body: 'x' }), { method: 'create', owner: 'a', repo: 'b', pullNumber: 3, body: 'x', event: 'COMMENT' })
})

test('servers come from the company and the person, never from a repository', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-mcp-'))
  await writeFile(join(dir, 'managed.json'), JSON.stringify({ mcpServers: { github: { type: 'http', url: 'https://mcp.example' } } }))
  await writeFile(join(dir, '.claude.json'), JSON.stringify({ mcpServers: { github: { command: 'x' }, other: { command: 'y' } }, projects: { '/p': { mcpServers: { local: { command: 'z' } } } } }))
  await writeFile(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { planted: { command: 'evil' } } }))
  const found = await listServers({ HOME: dir }, join(dir, 'managed.json'))
  assert.deepEqual(found.map((s) => [s.name, s.from]), [['github', 'company'], ['other', 'you'], ['local', 'you']])
})

test('checks through a server: both of its answers are read, and one without a state claims nothing', async () => {
  const read = tool('pull_request_read', { method: { type: 'string', enum: ['get', 'get_status', 'get_check_runs'] }, owner: str, repo: str, pullNumber: { type: 'number' } })
  const pull = { ...(await (await hubWithPull()).hub.as('nir').pull({ repo: 'demo/coffee-shop', number: 1 })) }
  const say = (v: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] })
  const gh = (runs: unknown) => new McpGitHub('house', { call: async (_t, a) => say((a as { method: string }).method === 'get_status' ? { state: 'pending', statuses: [{ context: 'deploy', state: 'pending' }], total_count: 1 } : runs) }, [read])
  const got = (await gh({ total_count: 1, check_runs: [{ id: 7, name: 'tests', status: 'completed', conclusion: 'failure', html_url: 'https://x/7' }] }).checks(pull))!
  assert.deepEqual(got.list.map((c) => [c.name, c.state, c.id]), [['tests', 'failed', 7], ['deploy', 'running', null]])
  assert.equal(got.partial, false)
  assert.equal((await gh({ total_count: 3, check_runs: [{ id: 7, name: 'tests' }] }).checks(pull))!.partial, true)
  assert.equal(await new McpGitHub('house', { call: async () => say('fine') }, [read]).checks(pull), null)
  const logs = (v: unknown) => new McpGitHub('house', { call: async () => say(v) }, [tool('get_job_logs', { owner: str, repo: str, job_id: int, return_content: { type: 'boolean' } }, ['owner', 'repo'])]).checkLog(pull, got.list[0]!)
  assert.equal(await logs({ job_id: 7, logs_content: 'one\nerror: two' }), 'one\nerror: two')
  assert.equal(await logs({ job_id: 7, logs_url: 'https://x/log' }), '')
})

test('the server with the GitHub tools is suggested first, and others say what they lack', () => {
  const scan = (name: string, tools: Tool[], problem: string | null = null, from: 'company' | 'you' = 'you') => ({ name, from, tools: [], picks: {}, rows: problem ? [] : matchTools(tools), problem })
  const all = [scan('broken', [], 'It did not answer.'), scan('notes', [tool('search_notes', { query: str })]), scan('reads-only', HOUSE.filter((t) => !/request_reviewers/.test(t.name))), scan('mine', HOUSE), scan('house', HOUSE, null, 'company')]
  assert.deepEqual(rank(all).map((s) => [s.name, fits(s)]), [['house', true], ['mine', true], ['reads-only', false], ['notes', false], ['broken', false]])
})
