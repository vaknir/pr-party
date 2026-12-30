// GitHub through an MCP server. Servers name their tools and arguments differently, so each action
// PR Party needs is matched to a tool by name and arguments, and a person can correct the match.
// An action without a tool is reported. Nothing here ever falls back to `gh`.
import type { OpenPull } from './collide.ts'
import type { Check, Checks } from './ready.ts'
import { assertRef, fromRun, fromStatus, refKey, type GitHub, type LineComment, type Listed, type Pull, type PullRef, type RelayComment } from './github.ts'
import { texts, type McpClient, type Schema, type Tool, type ToolResult } from './mcp.ts'
import { isRelayComment, stampOf } from './state.ts'

export type Action = 'me' | 'search' | 'pull' | 'comments' | 'comment' | 'editComment' | 'review' | 'requestReview' | 'checks' | 'log'
type Need = {
  title: string
  /** Known tool names, best first, compared without punctuation and with "pull request" as "pr". */
  names: string[]
  /** For one tool with many methods: which of its methods to use. */
  modes: string[]
  args: Arg[]
  /** What happens without it; undefined when PR Party cannot work without it. */
  without?: string
}
type Arg = 'repo' | 'number' | 'query' | 'body' | 'commentId' | 'reviewers' | 'event' | 'job'

const NAMES: Record<Arg | 'owner' | 'page' | 'perPage' | 'sha' | 'comments' | 'mode', string[]> = {
  owner: ['owner', 'org', 'organization', 'repoowner', 'repositoryowner'],
  repo: ['repo', 'repository', 'reponame', 'repositoryname', 'fullname', 'repofullname'],
  number: ['pullnumber', 'prnumber', 'pullrequestnumber', 'issuenumber', 'number', 'pr', 'pullrequest', 'pullrequestid', 'prid', 'issue'],
  query: ['query', 'q', 'searchquery', 'search'],
  body: ['body', 'comment', 'text', 'content', 'message', 'commentbody'],
  commentId: ['commentid', 'id'],
  reviewers: ['reviewers', 'reviewer', 'usernames', 'logins', 'username'],
  event: ['event', 'reviewevent', 'reviewtype'],
  page: ['page'], perPage: ['perpage', 'pagesize', 'limit'], sha: ['commitid', 'commitsha', 'sha', 'headsha', 'ref', 'gitref'], job: ['jobid', 'checkrunid'], comments: ['comments'],
  mode: ['method', 'action', 'operation']
}
export const NEEDS: Record<Action, Need> = {
  me: { title: 'Know who you are', names: ['getme', 'whoami', 'getauthenticateduser', 'getcurrentuser', 'me'], modes: [], args: [] },
  search: { title: 'Find your pull requests', names: ['searchprs', 'searchpr', 'searchissues', 'searchissuesandprs'], modes: [], args: ['query'] },
  pull: { title: 'Read a pull request', names: ['prread', 'getpr', 'readpr', 'prget', 'getprdetails', 'fetchpr', 'viewpr'], modes: ['get', 'getpr', 'read', 'details'], args: ['repo', 'number'] },
  comments: { title: 'Read its comments', names: ['prread', 'issueread', 'getissuecomments', 'listissuecomments', 'listprcomments', 'getprcomments', 'listcomments', 'getcomments'], modes: ['getcomments', 'listcomments', 'comments'], args: ['repo', 'number'] },
  comment: { title: 'Post the status comment', names: ['addissuecomment', 'createissuecomment', 'addprcomment', 'createprcomment', 'commentonpr', 'commentonissue', 'addcomment', 'createcomment'], modes: ['create', 'add'], args: ['repo', 'number', 'body'] },
  editComment: { title: 'Update the status comment', names: ['updateissuecomment', 'editissuecomment', 'updateprcomment', 'editprcomment', 'updatecomment', 'editcomment'], modes: ['update', 'edit'], args: ['repo', 'commentId', 'body'], without: 'Every step is posted as a new comment instead.' },
  requestReview: { title: 'Ask for a review', names: ['requestprreviewers', 'requestreviewers', 'requestprreview', 'requestreview', 'addprreviewers', 'addreviewers', 'updatepr'], modes: ['requestreviewers', 'addreviewers', 'update'], args: ['repo', 'number', 'reviewers'] },
  review: { title: 'Post the review', names: ['prreviewwrite', 'createprreview', 'submitprreview', 'createandsubmitprreview', 'addprreview', 'createreview', 'submitreview'], modes: ['create', 'submit'], args: ['repo', 'number', 'body', 'event'], without: 'The review is posted as a normal comment instead.' },
  checks: { title: 'Read its checks', names: ['prread', 'getprcheckruns', 'getprchecks', 'listprchecks', 'getcheckruns', 'listcheckruns', 'getcheckrunsforref', 'listcheckrunsforref', 'getprstatus', 'getcombinedstatus', 'getcommitstatus', 'getchecks', 'listchecks'], modes: ['getcheckruns', 'getchecks', 'listcheckruns', 'getstatus'], args: ['repo'], without: 'PR Party then says that you have to look at the checks yourself.' },
  log: { title: 'Read the log of a failed check', names: ['getjoblogs', 'getjoblog', 'downloadjoblogs', 'getworkflowjoblogs', 'getcheckrunlogs', 'getcheckrunlog'], modes: ['getjoblogs', 'getlogs'], args: ['repo', 'job'], without: 'A failed check then waits for you, instead of being fixed by your agent.' }
}
const ACTIONS = Object.keys(NEEDS) as Action[]

export type Row = { action: Action; title: string; tool: string | null; problem: string | null; note: string | null; required: boolean }
export type Picks = Partial<Record<Action, string>>

const flat = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
const short = (tool: string) => flat(tool).replace(/pullrequest/g, 'pr')
const props = (t: Tool): Record<string, Schema> => t.inputSchema?.properties ?? {}
const prop = (t: Tool, arg: keyof typeof NAMES): string | undefined => {
  const keys = Object.keys(props(t))
  for (const n of NAMES[arg]) { const k = keys.find((x) => flat(x) === n); if (k) return k }
  return undefined
}
const types = (s: Schema | undefined): string[] => (s ? [s.type ?? [], ...(s.anyOf ?? []).map(types)].flat(3) as string[] : [])
const shaped = (s: Schema | undefined, v: string | number) => (typeof v === 'number' && types(s).includes('string') && !types(s).some((t) => t === 'number' || t === 'integer') ? String(v) : v)
const oneOf = (s: Schema | undefined, wanted: string[]): unknown => s?.enum?.find((e) => wanted.includes(flat(String(e))))

/** What is wrong with using this tool for the action, in words; null when it fits. */
function misfit(t: Tool, action: Action): string | null {
  const need = NEEDS[action]
  const filled = new Set<string>()
  for (const arg of need.args) {
    const key = prop(t, arg)
    if (!key) return arg === 'event' ? 'It cannot be told to comment without approving.' : `It has no input for the ${{ repo: 'repository', number: 'pull request number', query: 'search text', body: 'text', commentId: 'comment', reviewers: 'reviewer', job: 'job' }[arg]}.`
    filled.add(key)
  }
  if (action === 'review' && props(t)[prop(t, 'event')!]!.enum && !oneOf(props(t)[prop(t, 'event')!], ['comment'])) return 'It cannot be told to comment without approving.'
  const mode = prop(t, 'mode')
  if (mode && props(t)[mode]!.enum) {
    if (!oneOf(props(t)[mode], need.modes)) return 'It has no method for this.'
    filled.add(mode)
  }
  if (action === 'checks') {
    const at = [prop(t, 'number'), prop(t, 'sha')].filter((k) => k !== undefined)
    if (!at.length) return 'It has no input for the pull request number.'
    for (const k of at) filled.add(k)
  }
  for (const extra of ['owner', 'page', 'perPage', 'sha'] as const) { const k = prop(t, extra); if (k) filled.add(k) }
  const more = (t.inputSchema?.required ?? []).find((r) => !filled.has(r) && props(t)[r]?.default === undefined && props(t)[r]?.const === undefined)
  return more ? `It also asks for "${more}", which PR Party does not know.` : null
}

export function matchTools(tools: Tool[], picks: Picks = {}): Row[] {
  return ACTIONS.map((action): Row => {
    const need = NEEDS[action]
    const row = { action, title: need.title, required: need.without === undefined }
    const chosen = tools.find((t) => t.name === picks[action])
    const named = need.names.flatMap((n) => [...tools.filter((t) => short(t.name) === n), ...tools.filter((t) => short(t.name) !== n && n.length > 4 && short(t.name).endsWith(n))])
    const tool = chosen ?? named.find((t) => !misfit(t, action)) ?? named[0]
    if (!tool) return { ...row, tool: null, problem: 'No tool found for this.', note: need.without ?? null }
    const problem = misfit(tool, action)
    const note = problem ? (need.without ?? null) : action === 'review' && !prop(tool, 'comments') ? 'Findings go in the review text, not on the lines.' : null
    return { ...row, tool: tool.name, problem, note }
  })
}
export type Scan = { name: string; from: 'company' | 'you'; tools: string[]; rows: Row[]; picks: Picks; /** Why its tools could not be read. */ problem: string | null }
export const fits = (s: Scan): boolean => !s.problem && missing(s.rows).length === 0
/** The server to suggest first: it can do everything necessary, then most of the rest, then the company's own. */
export function rank(all: Scan[]): Scan[] {
  const score = (s: Scan) => [Number(!fits(s)), s.problem ? 99 : missing(s.rows).length, s.rows.filter((r) => r.problem).length, Number(s.from !== 'company'), Number(!/github/i.test(s.name))]
  return [...all].sort((a, b) => { const [x, y] = [score(a), score(b)]; const at = x.findIndex((v, n) => v !== y[n]); return at < 0 ? 0 : x[at]! - y[at]! })
}
export const missing = (rows: Row[]): Row[] => rows.filter((r) => r.required && r.problem)

type Values = { ref?: PullRef; query?: string; body?: string; commentId?: number; reviewers?: string[]; page?: number; perPage?: number; sha?: string; job?: number; comments?: LineComment[] }

export function toolArgs(t: Tool, action: Action, v: Values): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const set = (arg: keyof typeof NAMES, value: unknown) => {
    const key = prop(t, arg)
    if (key && value !== undefined) out[key] = typeof value === 'number' ? shaped(props(t)[key], value) : value
  }
  if (v.ref) {
    const [owner, repo] = v.ref.repo.split('/') as [string, string]
    const split = prop(t, 'owner') !== undefined
    if (split) set('owner', owner)
    set('repo', split ? repo : v.ref.repo)
    if (NEEDS[action].args.includes('number') || action === 'checks') set('number', v.ref.number)
  }
  for (const k of ['query', 'body', 'commentId', 'page', 'perPage', 'sha', 'comments', 'job'] as const) set(k, v[k])
  // Some servers answer with an address instead of the text, unless told not to.
  if (action === 'log') { const key = Object.keys(props(t)).find((k) => flat(k) === 'returncontent'); if (key) out[key] = true }
  if (v.reviewers) {
    const s = types(props(t)[prop(t, 'reviewers')!])
    set('reviewers', s.includes('array') || !s.includes('string') ? v.reviewers : v.reviewers.join(','))
  }
  if (NEEDS[action].args.includes('event')) set('event', oneOf(props(t)[prop(t, 'event')!], ['comment']) ?? 'COMMENT')
  const mode = prop(t, 'mode')
  if (mode && props(t)[mode]!.enum) out[mode] = oneOf(props(t)[mode], NEEDS[action].modes)
  return out
}

type Json = any
/** The JSON in an answer, wherever the server put it. */
function answers(r: ToolResult): Json[] {
  const out: Json[] = []
  for (const t of texts(r)) { try { out.push(JSON.parse(t)) } catch { /* words, not data */ } }
  if (r.structuredContent) out.push(r.structuredContent)
  return out
}
/** Breadth first, so `data.pull_request` is found before anything inside it. */
function find<T>(roots: Json[], test: (v: Json) => T | null | undefined): T | null {
  let level = roots
  for (let depth = 0; depth < 4 && level.length; depth++) {
    for (const v of level) { const hit = v && typeof v === 'object' ? test(v) : null; if (hit) return hit }
    level = level.flatMap((v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.values(v) : []))
  }
  return null
}
function list(roots: Json[], fits: (row: Json) => boolean): Json[] | null {
  const full = find(roots, (v) => (Array.isArray(v) && v.some((x) => x && typeof x === 'object' && fits(x)) ? v : null))
  if (full) return full
  const none = roots.some((v) => v === null || (typeof v === 'object' && !Array.isArray(v) && [v.total_count, v.totalCount, v.total, v.count].includes(0))) || find(roots, (v) => Array.isArray(v) && v.length === 0)
  return none ? [] : null
}
const any = (o: Json, ...keys: string[]): Json => { for (const k of keys) if (o?.[k] !== undefined && o[k] !== null) return o[k]; return undefined }
const loginOf = (v: Json): string => (typeof v === 'string' ? v : String(any(v, 'login', 'username') ?? ''))

export class McpGitHub implements GitHub {
  private login: string | null = null
  private asked = new Set<string>()
  private readonly client: Pick<McpClient, 'call'>
  private readonly tools: Tool[]
  private readonly rows: Row[]
  private readonly server: string
  constructor(server: string, client: Pick<McpClient, 'call'>, tools: Tool[], picks: Picks = {}) {
    this.server = server
    this.client = client
    this.tools = tools
    this.rows = matchTools(tools, picks)
  }
  private tool(action: Action): Tool | null {
    const row = this.rows.find((r) => r.action === action)!
    return row.problem ? null : this.tools.find((t) => t.name === row.tool) ?? null
  }
  private async use(action: Action, v: Values): Promise<Json[]> {
    if (v.ref) assertRef(v.ref)
    const t = this.tool(action)
    if (!t) throw new Error(`The MCP server "${this.server}" has no tool to ${NEEDS[action].title.toLowerCase()}.`)
    return answers(await this.client.call(t.name, toolArgs(t, action, v)))
  }
  private odd(action: Action): Error {
    return new Error(`PR Party could not read the answer of "${this.rows.find((r) => r.action === action)!.tool}" on "${this.server}".`)
  }

  async me(): Promise<string> {
    if (this.login) return this.login
    const login = find(await this.use('me', {}), (v) => (typeof any(v, 'login', 'username') === 'string' ? loginOf(v) : null))
    if (!login) throw this.odd('me')
    return (this.login = login)
  }

  async involvingMe(): Promise<Listed[]> {
    const search = async (q: string, mine: boolean) => {
      const rows = list(await this.use('search', { query: `is:open is:pr archived:false ${q}`, perPage: 100 }), (r) => typeof r.number === 'number')
      if (!rows) throw this.odd('search')
      return rows.map((r): Listed | null => {
        const url = String(any(r, 'html_url', 'htmlUrl', 'url') ?? '')
        const named = any(r.repository, 'full_name', 'fullName', 'nameWithOwner') ?? /\/repos\/([^/]+\/[^/]+)$/.exec(String(r.repository_url ?? ''))?.[1] ?? /([^/]+\/[^/]+)\/(?:pull|pulls|issues)\/\d+$/.exec(url)?.[1]
        return named ? { repo: String(named), number: r.number, title: String(r.title ?? ''), url, updatedAt: String(any(r, 'updated_at', 'updatedAt') ?? ''), author: loginOf(any(r, 'user', 'author')), mine } : null
      })
    }
    const theirs = await search('review-requested:@me', false)
    const mine = [...(await search('assignee:@me', true)), ...(await search('author:@me', true))]
    const seen = new Map<string, Listed>()
    this.asked = new Set(theirs.filter((r) => r !== null).map(refKey))
    for (const r of [...theirs, ...mine]) {
      if (!r) throw this.odd('search')
      seen.set(refKey(r), r)
    }
    return [...seen.values()]
  }

  async host(): Promise<null> { return null }
  async gaps(): Promise<string[]> { return [] }

  async pull(ref: PullRef): Promise<Pull> {
    const p = find(await this.use('pull', { ref }), (v) => (v.head && v.base ? v : null))
    const sha = any(p?.head, 'sha', 'oid')
    if (!p || !/^[0-9a-f]{40,64}$/.test(String(sha)) || !p.head.ref || !p.base.ref) throw this.odd('pull')
    const url = String(any(p, 'html_url', 'htmlUrl', 'url') ?? '')
    const site = /^https?:\/\/[^/]+(?=\/)/.exec(url)?.[0]
    const cloneUrl = any(p.base.repo, 'clone_url', 'cloneUrl') ?? (site && `${site}/${ref.repo}.git`)
    if (!cloneUrl) throw this.odd('pull')
    const requested = any(p, 'requested_reviewers', 'requestedReviewers')
    const merged = p.merged === true || Boolean(any(p, 'merged_at', 'mergedAt'))
    return {
      repo: ref.repo, number: ref.number, title: String(p.title ?? ''), body: String(p.body ?? ''), url, author: loginOf(any(p, 'user', 'author')),
      state: merged ? 'merged' : String(p.state).toLowerCase() === 'open' ? 'open' : 'closed',
      headSha: String(sha), headRef: String(p.head.ref), headRepo: any(p.head.repo, 'full_name', 'fullName', 'nameWithOwner') ?? null, baseRef: String(p.base.ref),
      defaultBranch: any(p.base.repo, 'default_branch', 'defaultBranch') ?? '', cloneUrl: String(cloneUrl), updatedAt: String(any(p, 'updated_at', 'updatedAt') ?? ''),
      // Some servers leave the reviewers out; the search has already said whether I am one.
      requested: Array.isArray(requested) ? requested.map(loginOf) : this.asked.has(refKey(ref)) ? [await this.me()] : [],
      mergeable: typeof p.mergeable === 'boolean' ? p.mergeable : /^(mergeable|conflicting)$/i.test(String(p.mergeable)) ? /^mergeable$/i.test(p.mergeable) : null
    }
  }
  /** Taken from the local copy instead: servers cut long answers short. */
  async diff(): Promise<null> { return null }

  async relayComments(ref: PullRef): Promise<RelayComment[]> {
    const found: RelayComment[] = []
    const t = this.tool('comments')
    const paged = t !== null && prop(t, 'page') !== undefined && prop(t, 'perPage') !== undefined
    for (let page = 1; page <= 10; page++) {
      const rows = list(await this.use('comments', paged ? { ref, page, perPage: 100 } : { ref }), (r) => typeof r.body === 'string')
      if (!rows) throw this.odd('comments')
      for (const c of rows) {
        const body = String(c.body ?? '')
        const id = Number(any(c, 'id', 'databaseId') ?? /#issuecomment-(\d+)/.exec(String(any(c, 'html_url', 'url') ?? ''))?.[1])
        if (isRelayComment(body) && Number.isSafeInteger(id)) found.push({ id, body, author: loginOf(any(c, 'user', 'author')) })
      }
      if (!paged || rows.length < 100) break
    }
    return found
  }
  /** No server seen so far can tell, so a person starts each agent unless they decided otherwise. */
  async lastEditor(): Promise<null> { return null }

  async createComment(ref: PullRef, body: string): Promise<number> {
    await this.use('comment', { ref, body })
    // Read it back: this gives its number, and shows that the hidden part survived the server.
    const stamp = stampOf(body)
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 1000))
      const own = (await this.relayComments(ref)).find((c) => stampOf(c.body) === stamp)
      if (own) return own.id
    }
    throw new Error(`The status comment was posted, but "${this.server}" does not give it back whole. PR Party cannot pass the turn through this server.`)
  }
  async updateComment(ref: PullRef, commentId: number, body: string): Promise<void> {
    if (!this.tool('editComment')) return void (await this.createComment(ref, body))
    await this.use('editComment', { ref, commentId, body })
  }
  async review(ref: PullRef, input: { sha: string; body: string; comments: LineComment[] }): Promise<void> {
    const t = this.tool('review')
    // The caller then puts every finding in the text.
    if (input.comments.length && (!t || !prop(t, 'comments'))) throw new Error('Line comments are not supported here')
    if (!t) return void (await this.use('comment', { ref, body: input.body }))
    await this.use('review', { ref, sha: input.sha, body: input.body, comments: input.comments.length ? input.comments : undefined })
  }
  async requestReview(ref: PullRef, login: string): Promise<void> { await this.use('requestReview', { ref, reviewers: [login] }) }
  /** No server seen so far can take a request back. The hand-off itself says who reviews. */
  async cancelRequest(): Promise<void> {}
  async editsComments(): Promise<boolean> { return this.tool('editComment') !== null }
  private opened = new Map<string, { stamp: string; pull: OpenPull }>()
  /** A search, then each pull request once per change: servers differ too much in how they list them. */
  async openPulls(repo: string): Promise<OpenPull[]> {
    assertRef({ repo, number: 1 })
    const rows = list(await this.use('search', { query: `is:open is:pr repo:${repo}`, perPage: 40 }), (r) => typeof r.number === 'number')
    if (!rows) throw this.odd('search')
    const found: OpenPull[] = []
    for (const r of rows.slice(0, 40)) {
      const key = `${repo}#${r.number}`
      const stamp = String(any(r, 'updated_at', 'updatedAt') ?? '')
      const had = this.opened.get(key)
      if (had && stamp && had.stamp === stamp) { found.push(had.pull); continue }
      const p = await this.pull({ repo, number: r.number })
      const pull = { repo, number: p.number, title: p.title, author: p.author, url: p.url, headSha: p.headSha, headRef: p.headRef, baseRef: p.baseRef, draft: r.draft === true }
      this.opened.set(key, { stamp, pull })
      found.push(pull)
    }
    return found
  }
  async checks(pull: Pull, sha = pull.headSha): Promise<Checks | null> {
    const t = this.tool('checks')
    if (!t || (sha !== pull.headSha && !prop(t, 'sha'))) return null
    const ref = { repo: pull.repo, number: pull.number }
    const mode = prop(t, 'mode')
    const both = mode && props(t)[mode]!.enum?.filter((m) => ['getcheckruns', 'getstatus'].includes(flat(String(m))))
    const read = async (over: object) => answers(await this.client.call(t.name, { ...toolArgs(t, 'checks', { ref, sha, perPage: 100 }), ...over }))
    const roots = both && both.length === 2 ? (await Promise.all(both.map((m) => read({ [mode]: m })))).flat() : await read({})
    // Names alone are not enough: an answer without any state is not understood, so nothing is claimed.
    const runs = list(roots, (r) => typeof r.name === 'string' && typeof r.status === 'string')
    const statuses = list(roots, (r) => typeof r.context === 'string' && typeof r.state === 'string')
    if (!runs && !statuses) return null
    const all = [...(runs ?? []).filter((r) => typeof r.status === 'string').map(fromRun), ...(statuses ?? []).filter((r) => typeof r.context === 'string').map(fromStatus)]
    return { list: all, awaited: [], partial: !runs || !statuses || (find(roots, (v) => (typeof v.total_count === 'number' ? v.total_count : null)) ?? 0) > all.length }
  }
  async checkLog(pull: Pull, check: Check): Promise<string> {
    const t = this.tool('log')
    if (!t || check.id === null) return ''
    const said = await this.client.call(t.name, toolArgs(t, 'log', { ref: { repo: pull.repo, number: pull.number }, job: check.id }))
    // Inside an object, or as it is. An address of the log is not the log.
    const inside = find(answers(said), (v) => { const l = any(v, 'logs_content', 'logsContent', 'logs', 'log', 'content', 'text'); return typeof l === 'string' ? l : null })
    const log = inside ?? texts(said).filter((x) => !/^\s*[{[]/.test(x)).join('\n')
    return /^\s*https?:\/\/\S+\s*$/.test(log) ? '' : log
  }
  async people(): Promise<string[]> { return [] }
}
