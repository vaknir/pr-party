// One person's side of the relay: finds pull requests waiting for them, runs their agent, and
// passes the turn on. Two of these, on two laptops, make a round.
import { randomUUID } from 'node:crypto'
import { AgentError, type Activity, type Agent, type Job, type Running } from './claude.ts'
import type { Checkouts } from './checkout.ts'
import type { Env } from './exec.ts'
import { commentableLines, refKey, type GitHub, type LineComment, type Pull, type PullRef } from './github.ts'
import { FIX_SCHEMA, REVIEW_SCHEMA, fixPrompt, reviewPrompt, testsFailedPrompt } from './prompts.ts'
import {
  newState, parseComment, parseFinding, plain, renderComment, sameLogin, LOGIN,
  type Finding, type RelayState
} from './state.ts'

export type Settings = {
  team: string[]
  autoStart: boolean
  notifyStart: boolean
  dailyRuns: number
  testCommand: string
  model: string
  /** Start although GitHub does not say who last edited the hand-off. */
  allowUnknownEditor?: boolean
}
export type Hold = { kind: 'manual' | 'limit' | 'login' | 'error' | 'trust' | 'stopped'; text: string }
export type RunInfo = {
  job: Job
  startedAt: number
  endedAt: number | null
  sessionId: string | null
  dir: string | null
  activity: Activity[]
  changedFiles: string[]
  filesRead: string[]
}
export type Item = {
  key: string
  repo: string
  number: number
  title: string
  url: string
  author: string
  updatedAt: string
  pullState: Pull['state']
  headSha: string
  requested: string[]
  commentId: number | null
  commentAuthor: string
  state: RelayState | null
  hold: Hold | null
  /** The person pressed Start: skip the checks that only guard automatic starts. */
  forced: boolean
  pendingFocus: string[]
  run: RunInfo | null
  /** A hand-off to me from somebody I have not accepted yet. Nothing in it is acted on. */
  invite?: { from: string; focus: string[]; sentAt: string } | null
  declined?: string
  /** Mine to send although another account opened it: found as mine, or added by its link. */
  mine?: boolean
  /** Sent from this computer. */
  sent?: boolean
}
export type Notice = { id: string; at: number; key: string; tone: 'start' | 'done' | 'you' | 'trouble' | 'info'; title: string; body: string }
export type Snapshot = {
  me: string | null
  items: Item[]
  notices: Notice[]
  trouble: string | null
  /** Why a pull request may not be listed. */
  gaps: string[]
  checkedAt: number | null
  /** While looking: how many of the pull requests to read have been read. Null before that is known. */
  progress: { done: number; total: number } | null
  runsToday: number
  settings: Settings
}
export interface Store {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}
export type RelayDeps = {
  github: GitHub
  checkouts: Checkouts
  agent: Agent
  store: Store
  settings(): Promise<Settings>
  /** Adds a login to the people whose hand-offs may start this person's agent. */
  trust(login: string): Promise<void>
  env(): Promise<Env>
  notify(n: Notice): void
  changed(): void
  now?(): number
}

const MAX_ACTIVITY = 60
const MAX_PARALLEL = 2
const TEST_RETRIES = 2
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 400)
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export class Relay {
  private readonly d: RelayDeps
  private items = new Map<string, Item>()
  private notices: Notice[] = []
  private running = new Map<string, Running | null>()
  private stopping = new Set<string>()
  private jobs = new Set<Promise<void>>()
  private login: string | null = null
  private settings: Settings = { team: [], autoStart: true, notifyStart: true, dailyRuns: 20, testCommand: '', model: '' }
  private trouble: string | null = null
  private gaps: string[] = []
  private progress: Snapshot['progress'] = null
  private checkedAt: number | null = null
  private day = { date: '', runs: 0 }
  private ticks = 0
  private ticking: Promise<void> | null = null
  private closed = false

  constructor(deps: RelayDeps) { this.d = deps }

  private now(): number { return this.d.now?.() ?? Date.now() }

  async load(): Promise<void> {
    const saved = (await this.d.store.get('relay')) as { items?: Item[]; notices?: Notice[]; day?: { date: string; runs: number } } | null
    for (const i of saved?.items ?? []) {
      if (i.run && !i.run.endedAt) i.run.endedAt = this.now()
      this.items.set(i.key, i)
    }
    this.notices = saved?.notices ?? []
    if (saved?.day) this.day = saved.day
    this.settings = await this.d.settings()
  }

  private saving: Promise<void> = Promise.resolve()
  private persist(): Promise<void> {
    const value = structuredClone({ items: [...this.items.values()], notices: this.notices, day: this.day })
    return (this.saving = this.saving.then(() => this.d.store.set('relay', value)).catch(() => {}))
  }
  private touch(): void {
    this.d.changed()
    void this.persist()
  }

  snapshot(): Snapshot {
    return structuredClone({
      me: this.login, items: [...this.items.values()].filter((i) => i.state || i.invite || this.isMine(i)), notices: this.notices,
      trouble: this.trouble, gaps: this.gaps, checkedAt: this.checkedAt, progress: this.progress, runsToday: this.day.date === this.today() ? this.day.runs : 0, settings: this.settings
    })
  }

  private today(): string { return new Date(this.now()).toISOString().slice(0, 10) }
  private isMe(login: string): boolean { return this.login !== null && sameLogin(login, this.login) }
  private isMine(i: Item): boolean { return i.pullState === 'open' && (i.mine === true || this.isMe(i.author)) }
  private trusted(login: string): boolean { return this.isMe(login) || this.settings.team.some((t) => sameLogin(t, login)) }

  private tell(tone: Notice['tone'], item: Item, title: string, body = ''): void {
    const n: Notice = { id: randomUUID(), at: this.now(), key: item.key, tone, title, body: body || `${item.title} · ${item.key}` }
    this.notices = [n, ...this.notices].slice(0, 40)
    if (tone !== 'start' || this.settings.notifyStart) this.d.notify(n)
    this.touch()
  }

  /** Looks once. Calls made while a look is under way share it. */
  tick(): Promise<void> {
    return (this.ticking ??= this.look().finally(() => { this.ticking = null }))
  }
  /** The person asked: everything is read again, after any look already under way. */
  async sync(): Promise<void> {
    await this.ticking
    this.ticks = 0
    await this.tick()
  }
  /** Resolves when every agent run that has started is over. */
  async idle(): Promise<void> { while (this.jobs.size) await Promise.all(this.jobs) }
  async close(): Promise<void> {
    this.closed = true
    for (const [key, r] of this.running) { this.stopping.add(key); r?.stop() }
    await Promise.race([this.idle(), new Promise((r) => setTimeout(r, 1500))])
    await this.saving
  }

  private async look(): Promise<void> {
    try {
      this.settings = await this.d.settings()
      this.login = await this.d.github.me()
      const listed = await this.d.github.involvingMe()
      this.gaps = await this.d.github.gaps()
      const every = this.ticks++ % 5 === 0
      const stale = new Map<string, PullRef>()
      for (const row of listed) {
        const have = this.items.get(refKey(row))
        if (!have || have.updatedAt !== row.updatedAt) stale.set(refKey(row), row)
      }
      for (const i of this.items.values()) {
        const active = i.state && i.state.turn !== 'done'
        if (i.pullState === 'open' && (active || every)) stale.set(i.key, i)
      }
      const failures: string[] = []
      const reading = [...stale].filter(([key]) => !this.running.has(key))
      for (const [n, [key, ref]] of reading.entries()) {
        this.progress = { done: n, total: reading.length }
        this.d.changed()
        if (this.running.has(key)) continue
        try { const i = await this.refresh(ref); if ((ref as { mine?: boolean }).mine) i.mine = true } catch (e) { failures.push(`${key}: ${errorText(e)}`) }
      }
      this.trouble = failures[0] ?? null
      this.checkedAt = this.now()
    } catch (e) {
      this.trouble = errorText(e)
    }
    this.progress = null
    this.touch()
    for (const i of this.items.values()) this.consider(i)
  }

  private async refresh(ref: PullRef): Promise<Item> {
    const pull = await this.d.github.pull({ repo: ref.repo, number: ref.number })
    const key = refKey(pull)
    const old = this.items.get(key)
    const item: Item = old ?? {
      key, repo: pull.repo, number: pull.number, title: '', url: '', author: '', updatedAt: '', pullState: 'open', headSha: '',
      requested: [], commentId: null, commentAuthor: '', state: null, hold: null, forced: false, pendingFocus: [], run: null
    }
    const before = item.state
    Object.assign(item, {
      title: pull.title, url: pull.url, author: pull.author, updatedAt: pull.updatedAt, pullState: pull.state, headSha: pull.headSha, requested: pull.requested
    })
    // GitHub can answer with an older copy of a comment we just changed.
    const known = item.state && item.commentId !== null ? item.state : null
    let best: { id: number; author: string; state: RelayState } | null = null
    let invite: Item['invite'] = null
    for (const c of await this.d.github.relayComments(pull)) {
      const state = parseComment(c.body)
      if (!state) continue
      if (!this.trusted(c.author)) {
        // Only the author themselves can ask, and only with a review request GitHub let them make.
        const asks = sameLogin(c.author, state.author) && this.isMe(state.reviewer) && state.turn === 'reviewer' && pull.requested.some((r) => this.isMe(r))
        if (asks && item.declined !== state.updatedAt) invite = { from: c.author, focus: state.focus.map((f) => f.text), sentAt: state.updatedAt }
        continue
      }
      // An agent's account may have opened it; then the person who sent it stands in as the author.
      if (!sameLogin(state.author, pull.author) && !this.trusted(state.author)) continue
      if (!best || state.updatedAt >= best.state.updatedAt) best = { id: c.id, author: c.author, state }
    }
    // An agent started while we were reading: its run owns the state now.
    if (this.running.has(key)) return item
    if (best) invite = null
    const asked = item.invite?.sentAt
    item.invite = invite
    if (best && known && best.state.updatedAt < known.updatedAt) return item
    item.state = best?.state ?? null
    item.commentId = best?.id ?? null
    item.commentAuthor = best?.author ?? ''
    this.items.set(key, item)
    if (invite && invite.sentAt !== asked) this.tell('you', item, `Accept from ${invite.from}?`, `They want your agent to review: ${item.title}`)
    this.announce(item, before)
    return item
  }

  /** Tells the person what changed on the other laptop since the last look. */
  private announce(item: Item, before: RelayState | null): void {
    const s = item.state
    if (!s || !before || before.updatedAt === s.updatedAt) return
    const other = this.isMe(s.author) ? s.reviewer : s.author
    if (s.turn === 'done' && before.turn !== 'done') this.tell('done', item, `Ready to merge: ${item.title}`, `${other}'s agent has nothing left to raise.`)
    else if (s.turn === 'person' && s.ask && this.isMe(s.ask.who) && before.turn !== 'person') this.tell('you', item, `Needs you: ${item.title}`, s.ask.why)
    else if (s.working && !before.working && this.isMe(s.author) && s.turn === 'reviewer') this.tell('start', item, `${s.reviewer}'s agent started reviewing`)
  }

  private jobFor(i: Item): Job | null {
    const s = i.state
    if (!s || i.pullState !== 'open') return null
    if (s.turn === 'reviewer' && this.isMe(s.reviewer) && !this.isMe(i.author) && (i.forced || s.working || s.round > 1 || i.requested.some((r) => this.isMe(r)))) return 'review'
    if (s.turn === 'author' && this.isMe(s.author)) return 'fix'
    return null
  }

  private consider(i: Item): void {
    if (this.closed || this.running.has(i.key)) return
    const job = this.jobFor(i)
    if (!job) { if (i.hold) { i.hold = null; this.touch() } return }
    if (i.hold && !i.forced) {
      const lifted = (i.hold.kind === 'manual' && this.settings.autoStart) || (i.hold.kind === 'limit' && !this.limitReached())
      if (!lifted) return
      i.hold = null
    }
    // Pushing to a pull request another account opened takes this person's own Send, not a teammate's word.
    if (job === 'fix' && !i.forced && !i.sent && !this.isMe(i.author)) return this.holdBack(i, 'trust', `${i.author} opened this pull request and you did not send it from here. Start your agent only if you want it to push there.`)
    if (!i.forced) {
      const verb = job === 'review' ? 'review' : 'fix'
      if (!this.settings.autoStart) return this.holdBack(i, 'manual', `Waiting for you to start the ${verb}.`)
      if (this.limitReached()) return this.holdBack(i, 'limit', `Your limit of ${this.settings.dailyRuns} agent runs a day is reached.`)
    }
    if (this.running.size >= MAX_PARALLEL) return
    this.launch(i, job)
  }
  private limitReached(): boolean { return (this.day.date === this.today() ? this.day.runs : 0) >= this.settings.dailyRuns }
  private holdBack(i: Item, kind: Hold['kind'], text: string): void {
    i.hold = { kind, text }
    i.forced = false
    this.tell(kind === 'manual' || kind === 'limit' ? 'you' : 'trouble', i, kind === 'login' ? 'Claude Code needs you to sign in' : `${kind === 'error' ? 'Your agent could not finish' : 'Your turn'}: ${i.title}`, text)
  }

  private launch(i: Item, job: Job): void {
    this.running.set(i.key, null)
    if (this.day.date !== this.today()) this.day = { date: this.today(), runs: 0 }
    let started: RelayState | null = null
    const work = (async () => {
      const forced = i.forced
      try {
        // Whoever edited the comment last wrote the instructions, so they must be on the team too.
        if (!forced && i.commentId !== null) {
          const editor = await this.d.github.lastEditor(i, i.commentId).catch(() => null)
          if (editor ? !this.trusted(editor) : !this.settings.allowUnknownEditor) {
            this.holdBack(i, 'trust', editor
              ? `${editor} changed the hand-off and is not one of your teammates. Read it before you start.`
              : 'GitHub did not say who last changed the hand-off. Read it before you start.')
            return
          }
        }
        this.day.runs++
        i.hold = null
        i.run = { job, startedAt: this.now(), endedAt: null, sessionId: null, dir: null, activity: [], changedFiles: [], filesRead: [] }
        const state = i.state!
        state.focus.push(...i.pendingFocus.splice(0).map((text) => ({ by: this.login!, text })))
        state.working = true
        await this.save(i, state)
        started = structuredClone(state)
        this.tell('start', i, job === 'review' ? 'Your agent started reviewing' : 'Your agent started fixing')
        if (job === 'review') await this.review(i, state)
        else await this.fix(i, state)
        i.forced = false
      } catch (e) {
        await this.failed(i, e, started)
      } finally {
        if (i.run) i.run.endedAt = this.now()
        this.running.delete(i.key)
        this.stopping.delete(i.key)
        this.touch()
      }
    })()
    this.jobs.add(work)
    void work.finally(() => this.jobs.delete(work))
  }

  private async failed(i: Item, e: unknown, started: RelayState | null): Promise<void> {
    const kind = e instanceof AgentError ? e.kind : 'failed'
    // On shutdown the comment keeps saying "working": the next start picks the turn up again.
    if (this.closed) return
    // Back to how the run found it, and the other side hears that nobody is working on it now.
    if (started) await this.save(i, { ...started, working: false, updatedAt: i.state!.updatedAt }).catch(() => {})
    if (kind === 'stopped') { i.hold = { kind: 'stopped', text: 'You stopped the agent.' }; i.forced = false }
    else this.holdBack(i, kind === 'login' ? 'login' : 'error', errorText(e))
  }

  private async save(i: Item, state: RelayState): Promise<void> {
    // Always later than what it replaces, even when the two laptops' clocks disagree.
    const before = state.updatedAt
    state.updatedAt = new Date(Math.max(this.now(), (Date.parse(before) || 0) + 1)).toISOString()
    try { await this.write(i, state) } catch (e) { state.updatedAt = before; throw e }
    i.state = state
  }
  private async write(i: Item, state: RelayState): Promise<void> {
    const body = renderComment(state)
    if (i.commentId !== null) {
      try { return await this.d.github.updateComment(i, i.commentId, body) } catch (e) {
        if (this.isMe(i.commentAuthor)) throw e // our own comment: a real failure, not a missing right
      }
      const own = (await this.d.github.relayComments(i)).find((c) => this.isMe(c.author))
      if (own) { i.commentId = own.id; i.commentAuthor = own.author; return this.d.github.updateComment(i, own.id, body) }
    }
    i.commentId = await this.d.github.createComment(i, body)
    i.commentAuthor = this.login!
  }

  private async runAgent(i: Item, request: { job: Job; dir: string; prompt: string; schema: object; resume?: string }) {
    if (this.stopping.has(i.key)) throw new AgentError('stopped', 'Stopped')
    const info = i.run!
    info.dir = request.dir
    const r = this.d.agent(
      { job: request.job, cwd: request.dir, prompt: request.prompt, schema: request.schema, model: this.settings.model, env: await this.d.env(), resume: request.resume },
      {
        onActivity: (a) => { info.activity = [...info.activity, a].slice(-MAX_ACTIVITY); this.d.changed() },
        onSession: (id) => { info.sessionId = id; this.touch() }
      }
    )
    this.running.set(i.key, r)
    if (this.stopping.has(i.key)) r.stop()
    try {
      const out = await r.done
      info.filesRead = [...new Set([...info.filesRead, ...out.filesRead])]
      return out
    } finally { this.running.set(i.key, null) }
  }
  private step(i: Item, text: string): void {
    i.run!.activity = [...i.run!.activity, { at: this.now(), kind: 'step' as const, text }].slice(-MAX_ACTIVITY)
    this.d.changed()
  }

  private async review(i: Item, state: RelayState): Promise<void> {
    const gh = this.d.github
    const pull = await gh.pull(i)
    this.step(i, 'Getting a separate copy of the code')
    const { dir, headSha } = await this.d.checkouts.open(pull, 'review')
    const rules = await this.d.checkouts.baseFile(pull, 'REVIEW.md')
    const diff = (await gh.diff(pull)) ?? (await this.d.checkouts.diff(pull, dir))
    const lines = commentableLines(diff)
    i.run!.changedFiles = [...lines.keys()]
    const result = await this.runAgent(i, { job: 'review', dir, prompt: reviewPrompt({ pull: { ...pull, headSha }, state, diff, rules }), schema: REVIEW_SCHEMA })
    const out = readReview(result.output)
    const earlier = state.findings.map((f): Finding => {
      const v = out.earlier.get(f.id)
      if (!v) return f.status === 'fixed' ? { ...f, status: 'open', reply: 'The reviewer did not confirm this fix.' } : f
      return { ...f, status: v.resolved ? 'fixed' : f.status === 'disputed' ? 'disputed' : 'open', reply: v.note || f.reply }
    })
    const fresh = out.findings.map((f, n): Finding => ({ ...f, id: `r${state.round}-${n + 1}`, status: 'open', reply: '' }))
    state.findings = [...earlier, ...fresh].slice(0, 40)
    state.checked = out.checked
    state.notChecked = [...out.notChecked]
    const unread = [...lines.keys()].filter((f) => !result.filesRead.includes(f))
    if (unread.length) state.notChecked.push(`Seen only in the diff, never opened: ${unread.slice(0, 5).join(', ')}${unread.length > 5 ? ` and ${unread.length - 5} more` : ''}`)
    if (state.tests !== 'passed') state.notChecked.push('Tests: nobody ran them for this round')
    state.summary = out.summary
    state.reviewedSha = headSha
    if (state.tests === 'passed') state.checked.push(`Tests passed after ${state.author}'s fix`)

    const disputed = state.findings.filter((f) => f.status === 'disputed')
    // After the first round only real problems keep the loop going; small ones are left as comments.
    const open = state.findings.filter((f) => f.status === 'open' && (state.round === 1 || f.severity !== 'minor'))
    state.working = false
    state.ask = null
    if (disputed.length) { state.turn = 'person'; state.ask = { who: state.reviewer, why: `The two agents disagree on ${count(disputed.length, 'finding')}.` } }
    else if (!open.length) state.turn = 'done'
    else if (state.round >= state.maxRounds) { state.turn = 'person'; state.ask = { who: state.author, why: `${count(open.length, 'finding')} still open after ${state.round} rounds.` } }
    else state.turn = 'author'

    await this.postReview(pull, headSha, state, fresh, lines)
    await this.save(i, state)
    if (state.turn === 'done') this.tell('done', i, `Ready to merge: ${i.title}`, 'Your agent has nothing left to raise.')
    else if (state.turn === 'person') this.tell('you', i, `${this.isMe(state.ask!.who) ? 'Needs you' : `Needs ${state.ask!.who}`}: ${i.title}`, state.ask!.why)
    else this.tell('info', i, `Review finished: ${count(open.length, 'finding')}`, `${state.author}'s agent is next: ${i.title}`)
  }

  private async postReview(pull: Pull, sha: string, state: RelayState, fresh: Finding[], lines: Map<string, Set<number>>): Promise<void> {
    const write = (f: Finding) => `**${f.severity}: ${plain(f.title, 300)}**\n\n${plain(f.detail, 3000)}`
    const comments: LineComment[] = []
    const loose: Finding[] = []
    for (const f of fresh) {
      if (f.file && f.line && lines.get(f.file)?.has(f.line)) comments.push({ path: f.file, line: f.line, body: write(f) })
      else loose.push(f)
    }
    const body = (rest: Finding[]) => [
      `Round ${state.round} by ${plain(state.reviewer)}'s agent. ${plain(state.summary, 1500)}`,
      ...rest.map((f) => write(f) + (f.file ? `\n\n${plain(f.file)}${f.line ? `:${f.line}` : ''}` : ''))
    ].join('\n\n')
    try { await this.d.github.review(pull, { sha, body: body(loose), comments }) } catch (e) {
      if (!comments.length) throw e
      await this.d.github.review(pull, { sha, body: body(fresh), comments: [] })
    }
  }

  private async fix(i: Item, state: RelayState): Promise<void> {
    const pull = await this.d.github.pull(i)
    if (!pull.headRepo || !sameLogin(pull.headRepo, pull.repo)) throw new Error('This pull request comes from a fork, or GitHub does not say where it comes from. PR Relay only pushes to branches of the same repository.')
    this.step(i, 'Getting a separate copy of the code')
    const { dir } = await this.d.checkouts.open(pull, 'fix')
    const open = state.findings.filter((f) => f.status === 'open')
    let result = await this.runAgent(i, { job: 'fix', dir, prompt: fixPrompt({ pull, state }), schema: FIX_SCHEMA })
    const command = this.settings.testCommand.trim()
    if (command) {
      for (let attempt = 0; ; attempt++) {
        this.step(i, `Running ${command}`)
        const tests = await this.d.checkouts.runTests(dir, command)
        if (this.stopping.has(i.key)) throw new AgentError('stopped', 'Stopped')
        if (tests.ok) break
        if (attempt >= TEST_RETRIES) {
          return this.askPerson(i, state, state.author, `Tests still fail after ${TEST_RETRIES + 1} tries. Nothing was pushed; the changes are in ${state.author}'s separate copy.`)
        }
        this.step(i, 'Tests failed, trying again')
        result = await this.runAgent(i, { job: 'fix', dir, prompt: testsFailedPrompt(command, tests.output), schema: FIX_SCHEMA, resume: result.sessionId ?? undefined })
      }
    }
    const out = readFix(result.output)
    state.findings = state.findings.map((f): Finding => {
      if (f.status !== 'open') return f
      const a = out.answers.get(f.id)
      return a ? { ...f, status: a.disagree ? 'disputed' : 'fixed', reply: a.reply } : { ...f, reply: 'The agent did not answer this one.' }
    })
    this.step(i, 'Pushing the fix')
    const sha = await this.d.checkouts.commitAndPush(pull, dir, `${out.summary || 'Address review findings'}\n\nPR Relay, round ${state.round}`)
    state.tests = command ? 'passed' : 'not-run'
    if (sha) i.headSha = sha
    const mine = state.findings.filter((f) => open.some((o) => o.id === f.id))
    const disputed = mine.filter((f) => f.status === 'disputed')
    if (disputed.length) return this.askPerson(i, state, state.reviewer, `${state.author}'s agent disagrees with ${count(disputed.length, 'finding')}.`)
    if (!sha) return this.askPerson(i, state, state.author, `${state.author}'s agent did not change anything.`)
    await this.toReviewer(i, state)
    this.tell('info', i, 'Fix pushed', `${state.reviewer}'s agent is next: ${i.title}`)
  }

  private async askPerson(i: Item, state: RelayState, who: string, why: string): Promise<void> {
    Object.assign(state, { working: false, turn: 'person', ask: { who, why } })
    await this.save(i, state)
    this.tell('you', i, `${this.isMe(who) ? 'Needs you' : `Needs ${who}`}: ${i.title}`, why)
  }
  private async toReviewer(i: Item, state: RelayState): Promise<void> {
    Object.assign(state, { working: false, turn: 'reviewer', ask: null, round: state.round + 1 })
    state.maxRounds = Math.max(state.maxRounds, state.round)
    await this.save(i, state)
    // From the second round on the comment alone passes the turn; the request only shows it on GitHub.
    await this.d.github.requestReview(i, state.reviewer).catch(() => {})
  }

  // What the person can do from the panel.

  async send(ref: PullRef, reviewer: string, focus: string): Promise<void> {
    this.settings = await this.d.settings()
    this.login ??= await this.d.github.me()
    if (!LOGIN.test(reviewer)) throw new Error('Type the GitHub username of a teammate')
    if (this.isMe(reviewer)) throw new Error('Choose somebody else: this is your own username')
    const i = await this.refresh(ref)
    if (!this.isMine(i) && i.pullState === 'open') throw new Error('Add this pull request by its link first')
    if (sameLogin(reviewer, i.author)) throw new Error(`${reviewer} opened this pull request, so GitHub cannot ask them to review it`)
    if (i.pullState !== 'open') throw new Error('This pull request is not open any more')
    if (this.running.has(i.key) || i.state?.working) throw new Error('An agent is working on it right now')
    const text = focus.trim().slice(0, 600)
    const state = newState({ author: this.login, reviewer, focus: text ? [{ by: this.login, text }] : [], now: i.state?.updatedAt ?? new Date(this.now()).toISOString() })
    i.hold = null
    i.run = null
    i.sent = true
    // First, so that a teammate GitHub refuses leaves no hand-off behind.
    try { await this.d.github.requestReview(i, reviewer) } catch (e) {
      if (!/collaborator|422|Not Found/i.test(errorText(e))) throw e
      throw new Error(`GitHub does not accept ${reviewer} as a reviewer here. Invite them to the repository, and have them accept the invitation.`)
    }
    // Sending to somebody means their agent's answer may start mine.
    if (!this.trusted(reviewer)) await this.accepted(reviewer)
    await this.save(i, state)
    this.tell('info', i, `Sent to ${reviewer}`, i.title)
  }

  /** A pull request the search did not list, by its link. Returns its key. */
  async add(link: string): Promise<string> {
    const m = /^\s*(?:https?:\/\/([\w.-]+(?::\d+)?)\/)?([\w.-]+\/[\w.-]+)(?:\/pulls?\/|#)(\d+)(?:[/?#]\S*)?\s*$/.exec(link)
    if (!m) throw new Error('Paste the link of a pull request, such as https://github.com/acme/shop/pull/42')
    const ref = { repo: m[2]!, number: Number(m[3]) }
    const other = (host: string) => new Error(`That pull request is on ${m[1]}, but PR Relay looks at ${host}. Change it under GitHub access.`)
    const host = await this.d.github.host()
    if (m[1] && host && !sameLogin(m[1], host)) throw other(host)
    this.login = await this.d.github.me()
    let i: Item
    try { i = await this.refresh(ref) } catch (e) {
      if (!/404|Not Found/i.test(errorText(e))) throw e
      throw new Error(`${host ?? 'GitHub'} does not show ${refKey(ref)} to ${this.login}. Is that the right account, and does the organization allow this way in?`)
    }
    const real = /^https?:\/\/([^/]+)/.exec(i.url)?.[1]
    if (m[1] && real && !sameLogin(m[1], real)) { this.items.delete(i.key); throw other(real) }
    if (i.pullState !== 'open') { this.items.delete(i.key); throw new Error(`${i.key} is ${i.pullState === 'merged' ? 'merged already' : 'closed'}`) }
    i.mine = true
    this.touch()
    return i.key
  }
  /** Another host or account: what is known here belongs to the old one. The pull requests keep their state. */
  forget(): void {
    if (this.running.size) throw new Error('An agent is working. Wait for it, or stop it first')
    this.items.clear()
    this.login = null
    this.checkedAt = null
    this.trouble = null
    this.touch()
  }

  private async accepted(login: string): Promise<void> {
    await this.d.trust(login)
    this.settings = await this.d.settings()
    if (!this.trusted(login)) throw new Error(`${login} could not be added to your teammates`)
  }
  async accept(key: string): Promise<void> {
    const i = this.item(key)
    if (!i.invite) throw new Error('This request is not waiting any more')
    await this.accepted(i.invite.from)
    this.consider(await this.refresh(i))
    this.touch()
  }
  decline(key: string): void {
    const i = this.item(key)
    i.declined = i.invite?.sentAt
    i.invite = null
    this.touch()
  }
  /** Who to suggest while typing a username: earlier teammates first, then people with access. */
  async people(repo: string): Promise<string[]> {
    const access = await this.d.github.people(repo).catch(() => [])
    const all = [...this.settings.team, ...access].filter((l) => LOGIN.test(l) && !this.isMe(l))
    return all.filter((l, n) => all.findIndex((x) => sameLogin(x, l)) === n)
  }

  private item(key: string): Item {
    const i = this.items.get(key)
    if (!i) throw new Error('This pull request is not in PR Relay any more')
    return i
  }
  start(key: string): void {
    const i = this.item(key)
    if (this.running.has(key)) return
    const job = this.jobFor({ ...i, forced: true })
    if (!job) throw new Error('It is not your turn on this pull request')
    i.forced = true
    this.consider(i)
    if (!this.running.has(key)) throw new Error('Two agents are already working. This one starts after them.')
  }
  stop(key: string): void {
    if (!this.running.has(key)) return
    this.stopping.add(key)
    this.running.get(key)?.stop()
  }
  /** Returns whether a running agent took it now, or it waits for your agent's next turn. */
  steer(key: string, text: string): 'now' | 'next' {
    const i = this.item(key)
    const clean = text.trim().slice(0, 600)
    if (!clean) throw new Error('Write what to look at first')
    if (this.running.get(key)?.steer(clean)) {
      i.state?.focus.push({ by: this.login!, text: clean })
      this.touch()
      return 'now'
    }
    i.pendingFocus = [...i.pendingFocus, clean].slice(-5)
    this.touch()
    return 'next'
  }
  /** A person settles what the agents could not. */
  async decide(key: string, choice: 'fix' | 'review' | 'done', note: string): Promise<void> {
    const i = await this.refresh(this.item(key))
    const s = i.state
    if (!s || s.turn !== 'person' || i.pullState !== 'open') throw new Error('Nothing is waiting for a decision here any more')
    if (!this.isMe(s.author) && !this.isMe(s.reviewer)) throw new Error('This pull request is between other people')
    const text = note.trim().slice(0, 600)
    if (text) s.focus.push({ by: this.login!, text })
    s.ask = null
    if (choice === 'done') {
      s.turn = 'done'
      await this.save(i, s)
    } else if (choice === 'fix') {
      s.findings = s.findings.map((f) => (f.status === 'disputed' ? { ...f, status: 'open', reply: `${this.login} decided this should be fixed.` } : f))
      if (!s.findings.some((f) => f.status === 'open')) throw new Error('There is nothing left to fix')
      s.turn = 'author'
      s.maxRounds = Math.max(s.maxRounds, s.round + 1)
      await this.save(i, s)
    } else {
      s.findings = s.findings.map((f) => (f.status === 'disputed' ? { ...f, status: 'fixed', reply: `${this.login} accepted the author's answer.` } : f))
      if (this.isMe(s.reviewer)) {
        Object.assign(s, { turn: 'reviewer', round: s.round + 1 })
        s.maxRounds = Math.max(s.maxRounds, s.round)
        await this.save(i, s)
        i.forced = true
      } else await this.toReviewer(i, s)
    }
    this.touch()
    this.consider(i)
  }
  clearNotices(): void { this.notices = []; this.touch() }
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const s = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')

function readReview(output: unknown) {
  const o = rec(output)
  if (!Array.isArray(o.findings) || !Array.isArray(o.checked)) throw new AgentError('failed', 'The agent finished without a usable result')
  const list = (v: unknown) => arr(v).map((x) => s(x, 240)).filter(Boolean).slice(0, 20)
  return {
    summary: s(o.summary, 1500), checked: list(o.checked), notChecked: list(o.notChecked),
    findings: o.findings.slice(0, 20).map(parseFinding).filter((f): f is Finding => f !== null),
    earlier: new Map(arr(o.earlier).map((e) => [s(rec(e).id, 40), { resolved: rec(e).resolved === true, note: s(rec(e).note, 1500) }] as const))
  }
}
function readFix(output: unknown) {
  const o = rec(output)
  if (!Array.isArray(o.findings)) throw new AgentError('failed', 'The agent finished without a usable result')
  return {
    summary: s(o.summary, 200).replace(/\s+/g, ' ').trim(),
    answers: new Map(o.findings.map((e) => [s(rec(e).id, 40), { disagree: rec(e).action === 'disagree', reply: s(rec(e).reply, 1500) }] as const))
  }
}
