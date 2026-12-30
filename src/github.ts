// Everything PR Party needs from GitHub, and the first way in: the `gh` program. The other way,
// an MCP server, is in mcp-github.ts.
import { isRelayComment } from './state.ts'
import type { OpenPull } from './collide.ts'
import type { Check, Checks } from './ready.ts'
import { CommandError, run, type Env } from './exec.ts'

export type PullRef = { repo: string; number: number }
export type Pull = PullRef & {
  title: string
  body: string
  url: string
  author: string
  state: 'open' | 'closed' | 'merged'
  headSha: string
  headRef: string
  headRepo: string | null
  baseRef: string
  defaultBranch: string
  cloneUrl: string
  updatedAt: string
  requested: string[]
  /** Null while GitHub is still finding out, or when it does not say. */
  mergeable: boolean | null
}
export type RelayComment = { id: number; body: string; author: string }
export type Listed = PullRef & { title: string; updatedAt: string; url: string; author: string; /** Mine to send, also when an agent's account opened it. */ mine: boolean }
export type LineComment = { path: string; line: number; body: string }

export interface GitHub {
  me(): Promise<string>
  /** Open pull requests waiting for my review, my own, and those assigned to me. */
  involvingMe(): Promise<Listed[]>
  /** The host it looks at; null when only the server knows. */
  host(): Promise<string | null>
  /** Reasons why the last search may have missed something, in words for a person. */
  gaps(): Promise<string[]>
  pull(ref: PullRef): Promise<Pull>
  /** Null: take it from the local copy. */
  diff(ref: PullRef): Promise<string | null>
  relayComments(ref: PullRef): Promise<RelayComment[]>
  /** Login of whoever last changed the comment; null when GitHub will not say. */
  lastEditor(ref: PullRef, commentId: number): Promise<string | null>
  createComment(ref: PullRef, body: string): Promise<number>
  updateComment(ref: PullRef, commentId: number, body: string): Promise<void>
  /** Always a plain comment review: an agent never approves in a person's name. */
  review(ref: PullRef, input: { sha: string; body: string; comments: LineComment[] }): Promise<void>
  requestReview(ref: PullRef, login: string): Promise<void>
  cancelRequest(ref: PullRef, login: string): Promise<void>
  /** False when every change has to be a new comment. */
  editsComments(): Promise<boolean>
  /** Everything open in one repository, the newest 100. */
  openPulls(repo: string): Promise<OpenPull[]>
  /** The checks on one commit; null when they cannot be read. */
  checks(pull: Pull, sha?: string): Promise<Checks | null>
  /** What a failed check printed; empty when it cannot be read. Written by whatever the pull request ran. */
  checkLog(pull: Pull, check: Check): Promise<string>
  /** Logins to suggest as reviewers. Only a convenience: empty when GitHub will not say. */
  people(repo: string): Promise<string[]>
}

export const refKey = (r: PullRef): string => `${r.repo}#${r.number}`
const REPO = /^[\w.-]+\/[\w.-]+$/
export function assertRef(r: PullRef): PullRef {
  if (!REPO.test(r.repo) || r.repo.split('/').some((p) => p === '.' || p === '..')) throw new Error('Unexpected repository name')
  if (!Number.isInteger(r.number) || r.number < 1) throw new Error('Unexpected pull request number')
  return r
}

type Json = any

export class GhCli implements GitHub {
  private missed: string[] = []
  private readonly env: () => Promise<Env>
  readonly host: () => Promise<string>
  constructor(env: () => Promise<Env>, host: () => Promise<string>) {
    this.env = env
    this.host = host
  }

  private async api(path: string, opts: { method?: string; body?: unknown; accept?: string; headers?: boolean } = {}): Promise<string> {
    const args = ['api', '--hostname', await this.host(), '-X', opts.method ?? 'GET', path]
    if (opts.headers) args.push('--include')
    if (opts.accept) args.push('-H', `Accept: ${opts.accept}`)
    if (opts.body !== undefined) args.push('--input', '-')
    try {
      const out = await run('gh', args, {
        env: await this.env(), timeoutMs: 40_000,
        input: opts.body === undefined ? undefined : JSON.stringify(opts.body)
      })
      return out.stdout
    } catch (e) {
      const said = e instanceof CommandError ? e.stderr : ''
      if (/gh auth login|HTTP 401|Bad credentials/i.test(said)) throw new Error(`You are signed out of GitHub. Run this in a terminal: gh auth login --hostname ${await this.host()}`)
      if (/was not found on this computer/.test(String(e))) throw new Error('PR Party reads GitHub with the `gh` program. Install it from cli.github.com, then run: gh auth login')
      throw e
    }
  }
  private async json(path: string, opts?: { method?: string; body?: unknown }): Promise<Json> {
    return JSON.parse(await this.api(path, opts))
  }

  async me(): Promise<string> {
    // Asked every time: `gh auth switch` can change the account while Orca is open.
    return String((await this.json('user')).login)
  }

  async involvingMe(): Promise<Listed[]> {
    const missed = new Set<string>()
    const search = async (q: string) => {
      const answer = await this.api(`search/issues?per_page=100&sort=updated&q=${encodeURIComponent(`is:open is:pr archived:false ${q}`)}`, { headers: true })
      const cut = /\r?\n\r?\n/.exec(answer)
      const found = JSON.parse(cut ? answer.slice(cut.index) : answer)
      if (/^x-github-sso:\s*partial-results/im.test(cut ? answer.slice(0, cut.index) : '')) missed.add('GitHub left out an organization that uses single sign-on. Allow your GitHub login for it: gh auth refresh')
      if (found.incomplete_results) missed.add('GitHub gave up before the search was complete.')
      if (found.total_count > found.items.length) missed.add(`Only the newest ${found.items.length} of ${found.total_count} are looked at.`)
      return found.items as Json[]
    }
    const [theirs, mine, assigned] = await Promise.all([search('review-requested:@me'), search('author:@me'), search('assignee:@me')])
    const env = await this.env()
    const variable = ((await this.host()) === 'github.com' ? ['GH_TOKEN', 'GITHUB_TOKEN'] : ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']).find((k) => env[k])
    if (variable) missed.add(`gh uses the token in ${variable}, which may not reach every repository.`)
    this.missed = [...missed]
    const own = new Set([...mine, ...assigned])
    const seen = new Map<string, Listed>()
    for (const item of [...theirs, ...own]) {
      const repo = String(item.repository_url).split('/').slice(-2).join('/')
      const row = { repo, number: item.number, title: item.title, updatedAt: item.updated_at, url: item.html_url, author: item.user?.login ?? '', mine: own.has(item) }
      seen.set(refKey(row), row)
    }
    return [...seen.values()]
  }
  async gaps(): Promise<string[]> { return this.missed }

  async pull(ref: PullRef): Promise<Pull> {
    assertRef(ref)
    const p = await this.json(`repos/${ref.repo}/pulls/${ref.number}`)
    return {
      ...ref, title: p.title, body: p.body ?? '', url: p.html_url, author: p.user.login,
      state: p.merged ? 'merged' : p.state === 'open' ? 'open' : 'closed',
      headSha: p.head.sha, headRef: p.head.ref, headRepo: p.head.repo?.full_name ?? null, baseRef: p.base.ref,
      defaultBranch: p.base.repo.default_branch, cloneUrl: p.base.repo.clone_url, updatedAt: p.updated_at,
      requested: (p.requested_reviewers ?? []).map((r: Json) => r.login), mergeable: typeof p.mergeable === 'boolean' ? p.mergeable : null
    }
  }
  async diff(ref: PullRef): Promise<string> {
    assertRef(ref)
    return this.api(`repos/${ref.repo}/pulls/${ref.number}`, { accept: 'application/vnd.github.diff' })
  }
  async relayComments(ref: PullRef): Promise<RelayComment[]> {
    assertRef(ref)
    const found: RelayComment[] = []
    for (let page = 1; page <= 10; page++) {
      const rows: Json[] = await this.json(`repos/${ref.repo}/issues/${ref.number}/comments?per_page=100&page=${page}`)
      for (const c of rows) if (isRelayComment(String(c.body))) found.push({ id: c.id, body: c.body, author: c.user?.login ?? '' })
      if (rows.length < 100) break
    }
    return found
  }
  async lastEditor(ref: PullRef, commentId: number): Promise<string | null> {
    assertRef(ref)
    const node = (await this.json(`repos/${ref.repo}/issues/comments/${commentId}`)).node_id
    const query = 'query($id:ID!){node(id:$id){...on IssueComment{author{login} editor{login}}}}'
    const out = await this.json('graphql', { method: 'POST', body: { query, variables: { id: node } } })
    const c = out.data?.node
    return c?.editor?.login ?? c?.author?.login ?? null
  }
  async createComment(ref: PullRef, body: string): Promise<number> {
    assertRef(ref)
    return (await this.json(`repos/${ref.repo}/issues/${ref.number}/comments`, { method: 'POST', body: { body } })).id
  }
  async updateComment(ref: PullRef, commentId: number, body: string): Promise<void> {
    assertRef(ref)
    await this.json(`repos/${ref.repo}/issues/comments/${commentId}`, { method: 'PATCH', body: { body } })
  }
  async review(ref: PullRef, input: { sha: string; body: string; comments: LineComment[] }): Promise<void> {
    assertRef(ref)
    await this.json(`repos/${ref.repo}/pulls/${ref.number}/reviews`, {
      method: 'POST',
      body: { commit_id: input.sha, event: 'COMMENT', body: input.body, comments: input.comments.map((c) => ({ ...c, side: 'RIGHT' })) }
    })
  }
  async requestReview(ref: PullRef, login: string): Promise<void> {
    assertRef(ref)
    await this.json(`repos/${ref.repo}/pulls/${ref.number}/requested_reviewers`, { method: 'POST', body: { reviewers: [login] } })
  }
  async cancelRequest(ref: PullRef, login: string): Promise<void> {
    assertRef(ref)
    await this.json(`repos/${ref.repo}/pulls/${ref.number}/requested_reviewers`, { method: 'DELETE', body: { reviewers: [login] } })
  }
  async editsComments(): Promise<boolean> { return true }
  async openPulls(repo: string): Promise<OpenPull[]> {
    assertRef({ repo, number: 1 })
    return (await this.json(`repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=100`) as Json[]).map((p) => ({
      repo, number: p.number, title: p.title, author: p.user?.login ?? '', url: p.html_url, headSha: p.head.sha, headRef: p.head.ref, baseRef: p.base.ref, draft: p.draft === true
    }))
  }
  private needed = new Map<string, { at: number; names: string[] }>()
  /** Checks the branch demands, from its protection and its rules. Not everybody may read them. */
  private async required(pull: Pull): Promise<string[]> {
    const key = `${pull.repo} ${pull.baseRef}`
    const known = this.needed.get(key)
    if (known && Date.now() - known.at < 600_000) return known.names
    const branch = encodeURIComponent(pull.baseRef)
    const [old, rules] = await Promise.all([
      this.json(`repos/${pull.repo}/branches/${branch}`).then((b) => (b.protection?.required_status_checks?.contexts ?? []) as string[], () => []),
      this.json(`repos/${pull.repo}/rules/branches/${branch}?per_page=100`).then((r: Json[]) => r.filter((x) => x.type === 'required_status_checks').flatMap((x) => (x.parameters?.required_status_checks ?? []).map((c: Json) => String(c.context))), () => [])
    ])
    const names = [...new Set([...old, ...rules])]
    this.needed.set(key, { at: Date.now(), names })
    return names
  }
  async checks(pull: Pull, sha = pull.headSha): Promise<Checks | null> {
    assertRef(pull)
    if (!/^[\w./-]+$/.test(sha)) return null
    const at = `repos/${pull.repo}/commits/${encodeURIComponent(sha)}`
    const refused = (e: unknown) => { if (/HTTP 40[34]|not accessible/i.test(String(e))) return null; throw e }
    const runs = async () => {
      const all: Json[] = []
      for (let page = 1; page <= 5; page++) {
        const got = await this.json(`${at}/check-runs?per_page=100&page=${page}`)
        all.push(...got.check_runs)
        if (all.length >= got.total_count || !got.check_runs.length) break
      }
      return all
    }
    const [own, statuses, names] = await Promise.all([runs().catch(refused), this.json(`${at}/status?per_page=100`).then((s) => s.statuses as Json[], refused), this.required(pull)])
    if (!own && !statuses) return null
    const list = [...(own ?? []).map(fromRun), ...(statuses ?? []).map(fromStatus)].map((c) => ({ ...c, required: names.includes(c.name) }))
    return { list, awaited: names.filter((n) => !list.some((c) => c.name === n)), partial: !own || !statuses }
  }
  async checkLog(pull: Pull, check: Check): Promise<string> {
    assertRef(pull)
    if (check.id === null) return ''
    const base = `repos/${pull.repo}`
    // In GitHub Actions a check has the number of its job.
    const log = await this.api(`${base}/actions/jobs/${check.id}/logs`).catch(() => '')
    if (log.trim()) return log
    const run = await this.json(`${base}/check-runs/${check.id}`).catch(() => null)
    const notes = await this.json(`${base}/check-runs/${check.id}/annotations?per_page=50`).catch(() => [])
    return [run?.output?.title, run?.output?.summary, run?.output?.text, ...(notes as Json[]).map((a) => `${a.path}:${a.start_line} ${a.annotation_level}: ${a.message}`)].filter(Boolean).join('\n')
  }
  async people(repo: string): Promise<string[]> {
    assertRef({ repo, number: 1 })
    return (await this.json(`repos/${repo}/assignees?per_page=100`) as Json[]).filter((u) => u.type !== 'Bot').map((u) => String(u.login))
  }
}

/** GitHub calls a skipped or neutral check good enough to merge, so do we. */
export const fromRun = (r: Json): Check => ({
  name: String(r.name ?? ''), id: Number.isSafeInteger(Number(r.id)) && r.id ? Number(r.id) : null, url: r.html_url ?? r.details_url ?? null, required: false,
  state: String(r.status).toLowerCase() !== 'completed' ? 'running' : ['success', 'neutral', 'skipped'].includes(String(r.conclusion).toLowerCase()) ? 'passed' : 'failed'
})
export const fromStatus = (s: Json): Check => ({
  name: String(s.context ?? ''), id: null, url: s.target_url ?? null, required: false,
  state: { success: 'passed', pending: 'running', expected: 'running' }[String(s.state).toLowerCase()] as Check['state'] ?? 'failed'
})

/** Lines of the new version that a review comment may point at, per file. */
export function commentableLines(diff: string): Map<string, Set<number>> {
  const files = new Map<string, Set<number>>()
  let lines: Set<number> | null = null
  let next = 0
  let left = 0
  let leftOld = 0
  for (const row of diff.split('\n')) {
    if (left > 0 || leftOld > 0) {
      if (row.startsWith('+')) { lines?.add(next++); left-- }
      else if (row.startsWith('-')) leftOld--
      else if (!row.startsWith('\\')) { lines?.add(next++); left--; leftOld-- }
      continue
    }
    if (row.startsWith('diff --git ')) lines = null
    else if (row.startsWith('+++ b/')) files.set(row.slice(6), (lines = new Set()))
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row)
    if (hunk) { leftOld = Number(hunk[1] ?? 1); next = Number(hunk[2]); left = Number(hunk[3] ?? 1) }
  }
  return files
}
