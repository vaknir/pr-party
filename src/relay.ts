// One person's side of the relay: finds pull requests waiting for them, runs their agent, and
// passes the turn on. Two of these, on two laptops, make a round.
import { randomUUID } from 'node:crypto'
import { AgentError, type Activity, type Agent, type Job, type Running } from './claude.ts'
import type { Checkouts } from './checkout.ts'
import { Collider, type Collision } from './collide.ts'
import type { Env } from './exec.ts'
import { commentableLines, refKey, type GitHub, type LineComment, type Pull, type PullRef } from './github.ts'
import { judge, naming, tellingPart, type Check, type Checks, type Gate } from './ready.ts'
import { FIX_SCHEMA, REPAIR_SCHEMA, REVIEW_SCHEMA, checksPrompt, conflictPrompt, fixPrompt, reviewPrompt, testsFailedPrompt } from './prompts.ts'
import {
  askAll, changeReviewers, merge, newAnswer, newId, newState, parseAnswer, parseComment, parseFinding, plain, logged, renderAnswer, renderComment, sameLogin, settle,
  LOGIN, MAX_REVIEWERS, type Answer, type Choice, type Finding, type RelayState, type Repair, type Result, type View
} from './state.ts'

export type Settings = {
  team: string[]
  autoStart: boolean
  notifyStart: boolean
  dailyRuns: number
  testCommand: string
  model: string
  /** Tell the author once when a reviewer has not finished after this many hours. 0: never. */
  nudgeHours?: number
  /** Warnings that two open pull requests conflict: with a notification, only in the panel, or not looked for. */
  collisions?: 'notify' | 'list' | 'off'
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
  /** The author's status comment, and what the reviewers have answered. */
  main: (RelayState & { old?: true }) | null
  answers: Answer[]
  /** The comments these came from, to check who last edited them. */
  sources: { id: number; owner: string }[]
  /** My own comments here: the status when I am the author, my answer when I review. */
  mainId: number | null
  answerId: number | null
  /** The status comment as I last wrote it. */
  wrote: string
  /** Both put together: the picture everybody sees. */
  state: View | null
  nudged: string[]
  /** Once the agents are done: may it be merged? Each laptop asks for itself. */
  gate: Gate | null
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
}
type From<T> = { value: T; id: number; owner: string }
type Found = { main: From<RelayState & { old?: true }> | null; answers: From<Answer>[]; invite: Item['invite'] }
export type Notice = { id: string; at: number; key: string; tone: 'start' | 'done' | 'you' | 'trouble' | 'info'; title: string; body: string }
export type Snapshot = {
  me: string | null
  items: Item[]
  notices: Notice[]
  trouble: string | null
  /** Why a pull request may not be listed. */
  gaps: string[]
  /** My open pull requests that get in the way of another one. */
  collisions: Collision[]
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
/** Tries at failed checks before a person is asked. */
const MAX_REPAIRS = 2
/** The turn has moved on while an agent was working: its result is not wanted any more. */
class Moved extends Error {}
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 400)
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export class Relay {
  private readonly d: RelayDeps
  private items = new Map<string, Item>()
  private notices: Notice[] = []
  private running = new Map<string, Running | null>()
  private stopping = new Set<string>()
  private moved = new Set<string>()
  private jobs = new Set<Promise<void>>()
  private login: string | null = null
  private settings: Settings = { team: [], autoStart: true, notifyStart: true, dailyRuns: 20, testCommand: '', model: '' }
  private trouble: string | null = null
  private gaps: string[] = []
  private collisions: Collision[] = []
  private collider = new Collider()
  private warned = new Set<string>()
  private comparing: Promise<void> | null = null
  private progress: Snapshot['progress'] = null
  private checkedAt: number | null = null
  private day = { date: '', runs: 0 }
  private ticks = 0
  private ticking: Promise<void> | null = null
  private closed = false

  constructor(deps: RelayDeps) { this.d = deps }

  private now(): number { return this.d.now?.() ?? Date.now() }

  async load(): Promise<void> {
    const saved = (await this.d.store.get('relay')) as { items?: Item[]; notices?: Notice[]; warned?: string[]; day?: { date: string; runs: number } } | null
    for (const i of saved?.items ?? []) {
      if (i.run && !i.run.endedAt) i.run.endedAt = this.now()
      if (!i.answers) Object.assign(i, { state: null, main: null, answers: [], sources: [], mainId: null, answerId: null, wrote: '', nudged: [], gate: null, hold: null, updatedAt: '' })
      i.gate ??= null
      this.items.set(i.key, i)
    }
    this.notices = saved?.notices ?? []
    this.warned = new Set(saved?.warned)
    if (saved?.day) this.day = saved.day
    this.settings = await this.d.settings()
  }

  private saving: Promise<void> = Promise.resolve()
  private persist(): Promise<void> {
    const value = structuredClone({ items: [...this.items.values()], notices: this.notices, day: this.day, warned: [...this.warned].slice(-500) })
    return (this.saving = this.saving.then(() => this.d.store.set('relay', value)).catch(() => {}))
  }
  private touch(): void {
    this.d.changed()
    void this.persist()
  }

  snapshot(): Snapshot {
    return structuredClone({
      me: this.login, items: [...this.items.values()].filter((i) => i.state || i.invite || this.isMine(i)), notices: this.notices,
      trouble: this.trouble, gaps: this.gaps, collisions: this.collisions, checkedAt: this.checkedAt, progress: this.progress, runsToday: this.day.date === this.today() ? this.day.runs : 0, settings: this.settings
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
  async idle(): Promise<void> { while (this.jobs.size) await Promise.all(this.jobs); await this.comparing }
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
        const active = i.state && (i.state.turn !== 'done' || !i.gate || i.gate.status === 'waiting' || i.gate.status === 'failed')
        if (i.pullState === 'open' && (active || every)) stale.set(i.key, i)
      }
      const failures: string[] = []
      for (const [key] of stale) if (this.running.has(key)) await this.stillWanted(this.items.get(key)!).catch(() => {})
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
    if ((this.ticks - 1) % 5 === 0) this.startComparing()
  }
  /** The person changed a setting in the panel: it counts now, not at the next look. */
  async reload(): Promise<void> {
    this.settings = await this.d.settings()
    this.startComparing()
    this.touch()
  }
  private startComparing(): void {
    if (this.settings.collisions === 'off') this.collisions = []
    else if (this.login && !this.closed) this.comparing ??= this.compare().catch(() => {}).finally(() => { this.comparing = null })
  }

  /** Every five minutes, or on Refresh: which open pull requests collide with one of mine? */
  private async compare(): Promise<void> {
    const mine = [...this.items.values()].filter((i) => this.isMine(i))
    const found: Collision[] = []
    for (const repo of [...new Set(mine.map((i) => i.repo))].slice(0, 10)) {
      if (this.settings.collisions === 'off') return
      const known = this.collisions.filter((c) => c.repo === repo)
      try {
        const open = await this.d.github.openPulls(repo)
        const own = (n: number) => mine.some((i) => i.repo === repo && i.number === n)
        const one = open.find((p) => own(p.number))
        if (!one || open.length < 2) continue
        const here = await this.d.checkouts.survey(await this.d.github.pull({ repo, number: one.number }), open)
        if (here) found.push(...await this.collider.of(repo).find(here.git, open, (p) => own(p.number), here.at, (p) => this.items.get(refKey(p))?.gate?.status === 'ready'))
      } catch { found.push(...known) } // tried again in five minutes
    }
    // It may have been turned off while Git was at work.
    if (this.closed || this.settings.collisions === 'off') return
    this.collisions = found
    // Only real conflicts are worth an interruption, all new ones in one notice, and each pair once.
    const key = (c: Collision) => `${c.repo} ${Math.min(c.first.number, c.second.number)} ${Math.max(c.first.number, c.second.number)}`
    const fresh = found.filter((c) => c.conflicts.length && !this.warned.has(key(c)))
    for (const c of fresh) this.warned.add(key(c))
    const c = this.settings.collisions === 'list' ? undefined : fresh[0]
    const item = c && (this.items.get(refKey(c.first)) ?? this.items.get(refKey(c.second)))
    if (item) {
      this.tell('you', item, fresh.length === 1 ? c.smooth ? `Merge #${c.first.number} before #${c.second.number}` : `#${c.first.number} and #${c.second.number} will conflict` : `${fresh.length} pairs of your pull requests will conflict`,
        fresh.length === 1 ? c.smooth ? `The other way round they conflict in ${naming(c.conflicts)}.` : `In ${naming(c.conflicts)}. Merge #${c.first.number} first. ${c.why}` : `The list says which to merge first. One of them: #${c.first.number} and #${c.second.number}.`)
    }
    this.touch()
  }

  private async refresh(ref: PullRef): Promise<Item> {
    const pull = await this.d.github.pull({ repo: ref.repo, number: ref.number })
    const key = refKey(pull)
    const old = this.items.get(key)
    const item: Item = old ?? {
      key, repo: pull.repo, number: pull.number, title: '', url: '', author: '', updatedAt: '', pullState: 'open', headSha: '',
      requested: [], state: null, main: null, answers: [], sources: [], mainId: null, answerId: null, wrote: '', nudged: [], gate: null, hold: null, forced: false, pendingFocus: [], run: null
    }
    const before = item.state
    Object.assign(item, {
      title: pull.title, url: pull.url, author: pull.author, updatedAt: pull.updatedAt, pullState: pull.state, headSha: pull.headSha, requested: pull.requested
    })
    const found = await this.read(pull)
    // An agent started while we were reading: its run owns the state now.
    if (this.running.has(key)) return item
    const asked = item.invite?.sentAt
    item.invite = found.invite && item.declined !== found.invite.sentAt ? found.invite : null
    this.take(item, found)
    const s = item.state
    if (!s) item.hold = null
    if (before && !s && before.reviewers.some((r) => this.isMe(r)) && found.main) {
      this.tell('info', item, 'You are off this review', `${found.main.value.author} gave it to ${found.main.value.reviewers.join(' and ')}: ${item.title}`)
    }
    this.items.set(key, item)
    if (item.invite && item.invite.sentAt !== asked) this.tell('you', item, `Accept from ${item.invite.from}?`, `They want your agent to review: ${item.title}`)
    this.announce(item, before)
    await this.keep(item)
    this.nudge(item)
    await this.checkGate(item, pull)
    return item
  }

  /** The newest status and answers in the comments, each only from the person it belongs to. */
  private async read(pull: PullRef & { author: string; requested: string[] }): Promise<Found> {
    let main: Found['main'] = null
    let invite: Found['invite'] = null
    const answers = new Map<string, From<Answer>>()
    for (const c of await this.d.github.relayComments(pull)) {
      const from = { id: c.id, owner: c.author }
      const state = parseComment(c.body)
      if (state) {
        // Before 0.5 either side could hold the status comment.
        if (!sameLogin(c.author, state.author) && !(state.old && sameLogin(state.author, pull.author))) continue
        if (this.trusted(c.author)) {
          if (!main || state.updatedAt >= main.value.updatedAt) main = { value: state, ...from }
        } else if (state.turn === 'reviewer' && sameLogin(c.author, state.author) && state.asked.some((a) => this.isMe(a)) && pull.requested.some((r) => this.isMe(r))) {
          // Only the author themselves can ask, and only with a review request GitHub let them make.
          invite = { from: c.author, focus: state.focus.map((f) => f.text), sentAt: state.updatedAt }
        }
        continue
      }
      const answer = parseAnswer(c.body)
      const known = answers.get(c.author.toLowerCase())
      if (answer && sameLogin(answer.reviewer, c.author) && (!known || answer.updatedAt >= known.value.updatedAt)) answers.set(c.author.toLowerCase(), { value: answer, ...from })
    }
    return { main, answers: [...answers.values()], invite: main ? null : invite }
  }
  /** GitHub can answer with an older copy of a comment: nothing known is replaced by something older. */
  private take(i: Item, found: Found): void {
    const { main } = found
    if (!main || !(this.isMe(main.value.author) || main.value.reviewers.some((r) => this.isMe(r)))) {
      Object.assign(i, { main: null, answers: [], sources: [], mainId: null, answerId: null, wrote: '', state: null })
      return
    }
    if (!i.main || main.value.updatedAt >= i.main.updatedAt) i.main = main.value
    const answers = found.answers.map(({ value }) => {
      const known = i.answers.find((a) => sameLogin(a.reviewer, value.reviewer))
      return known && known.updatedAt > value.updatedAt ? known : value
    })
    const mine = i.answers.find((a) => this.isMe(a.reviewer))
    if (mine && !answers.includes(mine) && !answers.some((a) => this.isMe(a.reviewer)) && this.now() - Date.parse(mine.updatedAt) < 60_000) answers.push(mine)
    i.answers = answers
    i.sources = [main, ...found.answers.filter((a) => i.main!.reviewers.some((r) => sameLogin(r, a.owner)))].map(({ id, owner }) => ({ id, owner }))
    if (this.isMe(main.owner)) i.mainId = main.id
    i.answerId = found.answers.find((a) => this.isMe(a.owner))?.id ?? i.answerId
    i.state = merge(i.main, i.answers)
  }
  /** The author's laptop writes down what the reviewers have answered, so the status comment is right for everybody. */
  private async keep(i: Item): Promise<void> {
    const { main, state } = i
    if (!main || !state || !this.isMe(main.author) || i.pullState !== 'open') return
    // An older version's agent may still be writing this one.
    const moved = state.id !== main.id || main.old === true
    if (!moved && (renderComment(state) === i.wrote || !(await this.d.github.editsComments()))) return
    // Writing it again would make somebody else's words look like mine to the reviewers' laptops.
    const stranger = await this.strangeEditor(i, true)
    if (stranger && !i.forced) { if (moved && i.hold?.kind !== 'trust') this.holdBack(i, 'trust', stranger); return }
    const asks = state.id !== main.id && state.turn === 'reviewer'
    await this.saveMain(i, state)
    if (asks) await this.request(i, state.asked)
  }
  /** Says once that a reviewer is taking long: the author can ask them, or change the reviewer. */
  private nudge(i: Item): void {
    const hours = this.settings.nudgeHours ?? 2
    const s = i.state
    if (!hours || !s || i.pullState !== 'open' || !this.isMe(s.author) || s.turn !== 'reviewer') return
    for (const r of s.reviews) {
      const mark = `${s.id} ${r.login} ${r.status}`
      if ((r.status !== 'waiting' && r.status !== 'working') || !r.since || i.nudged.includes(mark) || this.now() - Date.parse(r.since) < hours * 3_600_000) continue
      i.nudged = [...i.nudged, mark].slice(-20)
      this.tell('you', i, r.status === 'waiting' ? `${r.login} has not started yet` : `${r.login}'s agent has not finished`, `${r.status === 'waiting' ? 'Asked' : 'Started'} ${hours}+ hours ago: ${i.title}. Remind them, or change the reviewer.`)
    }
  }

  /** Tells the person what changed on the other laptop since the last look. */
  /** The agents are done, or a person was asked about the checks: what does GitHub say about the newest commit? */
  private async checkGate(i: Item, pull: Pull): Promise<void> {
    const s = i.state
    if (!s || i.pullState !== 'open' || !(s.turn === 'done' || (s.turn === 'person' && s.repair))) { i.gate = null; return }
    const before = i.gate
    const since = before?.sha === pull.headSha ? before.since : this.now()
    let checks: Checks | null = null
    try { checks = await this.d.github.checks(pull) } catch { if (before?.sha === pull.headSha) return }
    let mergeable = pull.mergeable
    // Some MCP servers leave it out. A trial merge here answers it, for each commit about every five minutes.
    if (mergeable === null && this.now() - since > 60_000) {
      const had = this.trials.get(i.key)
      if (had?.sha === pull.headSha && this.now() - had.at < 300_000) mergeable = had.clean
      else {
        const files = await this.d.checkouts.conflicts(pull).catch(() => null)
        mergeable = files && files.length === 0
        this.trials.set(i.key, { sha: pull.headSha, at: this.now(), clean: mergeable })
      }
    }
    const gate = judge({ sha: pull.headSha, reviewedSha: s.reviewedSha, mergeable, base: pull.baseRef, checks, since, now: this.now() })
    const waived = s.waived === gate.sha
    if (gate.status === 'failed' && waived) gate.text += ` ${this.isMe(s.author) ? 'You' : s.author} decided to go on anyway.`
    i.gate = gate
    const same = before?.sha === gate.sha && before.status === gate.status
    if (s.turn === 'done' && !same) {
      if (gate.status === 'ready') this.tell('done', i, `Ready to merge: ${i.title}`, gate.text)
      else if (gate.status === 'unknown') this.tell('done', i, `The review is done: ${i.title}`, gate.text)
    }
    if (!this.isMe(s.author) || i.main?.id !== s.id || i.main.old) return
    if (s.turn === 'person') {
      // Solved without us: somebody ran the check again, or resolved the conflict.
      if (gate.status === 'ready') { await this.saveMain(i, { ...i.main, id: newId(), turn: 'done', ask: null, repair: null }); this.tell('done', i, `Ready to merge: ${i.title}`, gate.text) }
      return
    }
    if (waived) return
    if (gate.status === 'conflict') {
      const files = await this.d.checkouts.conflicts(pull).catch(() => null)
      const repair: Repair = { kind: 'conflict', sha: gate.sha, names: files ?? [] }
      return this.askPerson(i, { repair }, this.login!, `It conflicts with ${pull.baseRef}${files?.length ? ` in ${naming(files)}` : ''}.`)
    }
    if (gate.status === 'failed') return this.checksFailed(i, pull, gate)
  }
  private trials = new Map<string, { sha: string; at: number; clean: boolean | null }>()

  /** My agent gets a failed check only when it can do something about it. */
  private async checksFailed(i: Item, pull: Pull, gate: Gate): Promise<void> {
    const failed = gate.checks.filter((c) => c.state === 'failed')
    const names = [...new Set(failed.map((c) => c.name))]
    const repair: Repair = { kind: 'checks', sha: gate.sha, names }
    const what = `${naming(names)} ${names.length > 1 ? 'fail' : 'fails'}`
    if (i.main!.repairs >= MAX_REPAIRS) return this.askPerson(i, { repair }, this.login!, `${what} after ${MAX_REPAIRS} tries to fix it.`)
    const base = await this.d.github.checks(pull, pull.baseRef).catch(() => null)
    const broken = (n: string) => base?.list.some((c) => c.name === n && c.state === 'failed') === true
    if (names.every(broken)) return this.askPerson(i, { repair }, this.login!, `${what}, and on ${pull.baseRef} too. This pull request may not be the cause.`)
    if (!(await this.failures(pull, failed)).length) return this.askPerson(i, { repair }, this.login!, `${what}, and PR Relay cannot read why.`)
    await this.saveMain(i, { ...i.main!, id: newId(), turn: 'author', repair, repairs: i.main!.repairs + 1 })
    this.tell('info', i, `${what}: ${i.title}`, 'Your agent gets the error and fixes it.')
  }
  private async failures(pull: Pull, failed: Check[]): Promise<{ name: string; log: string }[]> {
    const found: { name: string; log: string }[] = []
    for (const c of failed.slice(0, 4)) {
      const log = tellingPart(await this.d.github.checkLog(pull, c).catch(() => ''))
      if (log.trim()) found.push({ name: c.name, log })
    }
    return found
  }

  private announce(item: Item, before: View | null): void {
    const s = item.state
    if (!s || !before) return
    if (s.turn === 'person' && s.ask && this.isMe(s.ask.who) && (before.turn !== 'person' || !this.isMe(before.ask?.who ?? ''))) this.tell('you', item, `Needs you: ${item.title}`, s.ask.why)
    if (!this.isMe(s.author) || s.turn !== 'reviewer') return
    for (const r of s.reviews) {
      const was = before.id === s.id ? before.reviews.find((x) => sameLogin(x.login, r.login))?.status : undefined
      if (was === r.status) continue
      if (r.status === 'working') this.tell('start', item, `${r.login}'s agent started reviewing`)
      else if (r.status === 'finished' && (was === 'working' || was === 'waiting')) {
        this.tell('info', item, `${r.login}'s agent finished: ${count(r.open, 'finding')}`, `Still waiting for ${s.reviews.filter((x) => x.status !== 'finished').map((x) => x.login).join(' and ')}: ${item.title}`)
      }
    }
  }

  /** Why a hand-off should be read by the person first, or null when only its owners wrote it. */
  private async strangeEditor(i: Item, unknownIsFine: boolean): Promise<string | null> {
    for (const c of i.sources) {
      const editor = await this.d.github.lastEditor(i, c.id).catch(() => null)
      if (editor ? !sameLogin(editor, c.owner) : !unknownIsFine) {
        return editor ? `${editor} changed the hand-off that ${c.owner} wrote. Read it before you start.` : 'GitHub did not say who last changed the hand-off. Read it before you start.'
      }
    }
    return null
  }
  private myAnswer(i: Item): Answer | undefined { return i.answers.find((a) => this.isMe(a.reviewer)) }
  private jobFor(i: Item): Job | null {
    const s = i.state
    // Work starts from the status comment itself, once the author's laptop has written the turn there.
    if (!s || !i.main || i.pullState !== 'open' || s.id !== i.main.id) return null
    if (s.turn === 'reviewer') {
      const me = s.reviews.find((r) => this.isMe(r.login))
      if (me && (me.status === 'waiting' || me.status === 'working') && !this.isMe(i.author) && (i.forced || me.status === 'working' || s.round > 1 || i.requested.some((r) => this.isMe(r)))) return 'review'
    }
    if (s.turn === 'author' && this.isMe(s.author)) return 'fix'
    return null
  }

  /** Answers changed by somebody else, which the author has to read before they count. */
  private unread(i: Item): boolean { return i.hold?.kind === 'trust' && i.main !== null && i.state?.id !== i.main.id && this.isMe(i.main.author) }

  private consider(i: Item): void {
    if (this.closed || this.running.has(i.key)) return
    const job = this.jobFor(i)
    if (!job) { if (i.hold && !this.unread(i)) { i.hold = null; this.touch() } return }
    if (i.hold && !i.forced) {
      const lifted = (i.hold.kind === 'manual' && this.settings.autoStart) || (i.hold.kind === 'limit' && !this.limitReached())
      if (!lifted) return
      i.hold = null
    }
    if (i.main!.old && job === 'review') return this.holdBack(i, 'error', `${i.main!.author} has an older PR Relay than you. It continues when both have the newest version.`)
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
    const work = (async () => {
      const forced = i.forced
      try {
        // Whoever edited a comment last wrote the instructions in it, so it must still be its owner.
        const stranger = forced ? null : await this.strangeEditor(i, this.settings.allowUnknownEditor === true)
        if (stranger) return this.holdBack(i, 'trust', stranger)
        this.day.runs++
        i.hold = null
        i.run = { job, startedAt: this.now(), endedAt: null, sessionId: null, dir: null, activity: [], changedFiles: [], filesRead: [] }
        if (job === 'review') await this.review(i)
        else await this.fix(i)
        i.forced = false
      } catch (e) {
        await this.failed(i, e, job)
      } finally {
        if (i.run) i.run.endedAt = this.now()
        this.running.delete(i.key)
        this.stopping.delete(i.key)
        this.moved.delete(i.key)
        this.touch()
      }
    })()
    this.jobs.add(work)
    void work.finally(() => this.jobs.delete(work))
  }

  private async failed(i: Item, e: unknown, job: Job): Promise<void> {
    if (e instanceof Moved) { i.forced = false; i.hold = null; return }
    const kind = e instanceof AgentError ? e.kind : 'failed'
    // On shutdown the comment keeps saying "working": the next start picks the turn up again.
    if (this.closed) return
    // The others hear that nobody is working on it now.
    if (job === 'review') {
      const a = this.myAnswer(i)
      if (a?.working) await this.saveAnswer(i, { ...a, working: null }).catch(() => {})
    } else if (i.main?.turn === 'author' && i.main.working) await this.saveMain(i, { ...i.main, working: false }).catch(() => {})
    if (kind === 'stopped') { i.hold = { kind: 'stopped', text: 'You stopped the agent.' }; i.forced = false }
    else this.holdBack(i, kind === 'login' ? 'login' : 'error', errorText(e))
  }

  /** Always later than what it replaces, even when the two laptops' clocks disagree. */
  private after(before: string): string { return new Date(Math.max(this.now(), (Date.parse(before) || 0) + 1)).toISOString() }
  private stamp(): string { return new Date(this.now()).toISOString() }

  private async saveMain(i: Item, next: RelayState & { old?: true; reviews?: unknown }): Promise<void> {
    const { old: _old, reviews: _derived, ...rest } = next
    const main: RelayState = { ...rest, updatedAt: this.after(i.main?.updatedAt ?? next.updatedAt) }
    // Known here at once, so a change made while GitHub answers builds on this one.
    const before = i.main
    const show = (m: typeof before) => { i.main = m; i.state = m && merge(m, i.answers) }
    show(main)
    const body = renderComment(i.state!)
    try {
      await this.inOrder(i, async () => { i.mainId = await this.put(i, i.mainId, body) })
      i.wrote = body
    } catch (e) {
      if (i.main === main) show(before)
      throw e
    }
  }
  private writing = new Map<string, Promise<void>>()
  private inOrder(i: Item, write: () => Promise<void>): Promise<void> {
    const next = (this.writing.get(i.key) ?? Promise.resolve()).catch(() => {}).then(write)
    this.writing.set(i.key, next)
    return next
  }
  private async saveAnswer(i: Item, next: Answer): Promise<void> {
    const answer = { ...next, updatedAt: this.after(next.updatedAt) }
    i.answerId = await this.put(i, i.answerId, renderAnswer(answer))
    i.answers = [...i.answers.filter((a) => !this.isMe(a.reviewer)), answer]
    i.state = i.main && merge(i.main, i.answers)
  }
  private async put(i: Item, id: number | null, body: string): Promise<number> {
    if (id === null) return this.d.github.createComment(i, body)
    await this.d.github.updateComment(i, id, body)
    return id
  }
  /** From the second round on the comment alone passes the turn; the request only shows it on GitHub. */
  private async request(i: Item, logins: string[]): Promise<void> {
    for (const l of logins) await this.d.github.requestReview(i, l).catch(() => {})
  }
  private async askFirst(i: Item, login: string): Promise<void> {
    if (!LOGIN.test(login)) throw new Error('Type the GitHub username of a teammate')
    if (this.isMe(login)) throw new Error('Choose somebody else: this is your own username')
    if (sameLogin(login, i.author)) throw new Error(`${login} opened this pull request, so GitHub cannot ask them to review it`)
    try { await this.d.github.requestReview(i, login) } catch (e) {
      if (!/collaborator|422|Not Found/i.test(errorText(e))) throw e
      throw new Error(`GitHub does not accept ${login} as a reviewer here. Invite them to the repository, and have them accept the invitation.`)
    }
    // Sending to somebody means their agent's answer may start mine.
    if (!this.trusted(login)) await this.accepted(login)
  }

  /** While my agent reviews: is my review of this turn still asked for? */
  private async stillWanted(i: Item): Promise<void> {
    if (i.run?.job !== 'review' || !i.main) return
    const pull = await this.d.github.pull(i)
    const now = (await this.read(pull)).main?.value
    if (!now || now.updatedAt < i.main.updatedAt) return // an older copy
    if (now.id === i.main.id && now.asked.some((a) => this.isMe(a)) && pull.state === 'open') { i.main = now; return }
    this.moved.add(i.key)
    this.running.get(i.key)?.stop()
    throw new Moved()
  }

  private async runAgent(i: Item, request: { job: Job; dir: string; prompt: string; schema: object; resume?: string }) {
    if (this.moved.has(i.key)) throw new Moved()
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
    if (this.stopping.has(i.key) || this.moved.has(i.key)) r.stop()
    try {
      const out = await r.done
      info.filesRead = [...new Set([...info.filesRead, ...out.filesRead])]
      return out
    } catch (e) {
      if (this.moved.has(i.key)) throw new Moved()
      throw e
    } finally { this.running.set(i.key, null) }
  }
  private step(i: Item, text: string): void {
    i.run!.activity = [...i.run!.activity, { at: this.now(), kind: 'step' as const, text }].slice(-MAX_ACTIVITY)
    this.d.changed()
  }

  private async review(i: Item): Promise<void> {
    const turn = i.main!.id
    const startedAt = this.stamp()
    const note = (text: string) => ({ turn, text })
    await this.saveAnswer(i, { ...newAnswer(this.login!, this.myAnswer(i)?.updatedAt ?? ''), working: turn, startedAt, focus: i.pendingFocus.splice(0).map(note) })
    this.tell('start', i, 'Your agent started reviewing')
    const state = structuredClone(i.state!)
    // Each reviewer answers for their own findings only.
    state.findings = state.findings.filter((f) => this.isMe(f.by))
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
    const fresh = out.findings.map((f, n): Finding => ({ ...f, id: `r${state.round}-${this.login}-${n + 1}`, by: this.login!, status: 'open', reply: '' }))
    const notChecked = [...out.notChecked]
    const unread = [...lines.keys()].filter((f) => !result.filesRead.includes(f))
    if (unread.length) notChecked.push(`Seen only in the diff, never opened: ${unread.slice(0, 5).join(', ')}${unread.length > 5 ? ` and ${unread.length - 5} more` : ''}`)
    await this.stillWanted(i)
    await this.postReview(pull, headSha, state.round, out.summary, fresh, lines)
    const done: Result = {
      turn, startedAt, finishedAt: this.stamp(), summary: out.summary, checked: out.checked, notChecked, findings: fresh, sha: headSha,
      earlier: [...out.earlier].map(([id, v]) => ({ id, ...v }))
    }
    await this.saveAnswer(i, { ...this.myAnswer(i)!, working: null, result: done })
    const s = i.state!
    const open = s.findings.filter((f) => f.status === 'open').length
    if (s.turn === 'done') this.tell('info', i, 'Review finished: nothing left to raise', `Next, the checks: ${i.title}`)
    else if (s.turn === 'person') this.tell('you', i, `${this.isMe(s.ask!.who) ? 'Needs you' : `Needs ${s.ask!.who}`}: ${i.title}`, s.ask!.why)
    else if (s.turn === 'reviewer') this.tell('info', i, `Review finished: ${count(fresh.length, 'finding')}`, `Waiting for ${s.reviews.filter((x) => x.status !== 'finished').map((x) => x.login).join(' and ')}: ${i.title}`)
    else this.tell('info', i, `Review finished: ${count(open, 'finding')}`, `${s.author}'s agent is next: ${i.title}`)
  }

  private async postReview(pull: Pull, sha: string, round: number, summary: string, fresh: Finding[], lines: Map<string, Set<number>>): Promise<void> {
    const write = (f: Finding) => `**${f.severity}: ${plain(f.title, 300)}**\n\n${plain(f.detail, 3000)}`
    const comments: LineComment[] = []
    const loose: Finding[] = []
    for (const f of fresh) {
      if (f.file && f.line && lines.get(f.file)?.has(f.line)) comments.push({ path: f.file, line: f.line, body: write(f) })
      else loose.push(f)
    }
    const body = (rest: Finding[]) => [
      `Round ${round} by ${plain(this.login!)}'s agent. ${plain(summary, 1500)}`,
      ...rest.map((f) => write(f) + (f.file ? `\n\n${plain(f.file)}${f.line ? `:${f.line}` : ''}` : ''))
    ].join('\n\n')
    try { await this.d.github.review(pull, { sha, body: body(loose), comments }) } catch (e) {
      if (!comments.length) throw e
      await this.d.github.review(pull, { sha, body: body(fresh), comments: [] })
    }
  }

  private async fix(i: Item): Promise<void> {
    await this.saveMain(i, {
      ...i.main!, working: true, log: logged(i.main!, { at: this.stamp(), who: this.login!, what: 'fixing', round: i.main!.round }),
      focus: [...i.main!.focus, ...i.pendingFocus.splice(0).map((text) => ({ by: this.login!, text }))]
    })
    this.tell('start', i, 'Your agent started fixing')
    const state = i.main!
    const pull = await this.d.github.pull(i)
    if (!pull.headRepo || !sameLogin(pull.headRepo, pull.repo)) throw new Error('This pull request comes from a fork, or GitHub does not say where it comes from. PR Relay only pushes to branches of the same repository.')
    this.step(i, 'Getting a separate copy of the code')
    const { dir } = await this.d.checkouts.open(pull, 'fix')
    if (state.repair) return this.repair(i, pull, dir, state.repair)
    const open = state.findings.filter((f) => f.status === 'open')
    const command = this.settings.testCommand.trim()
    const result = await this.untilTestsPass(i, dir, fixPrompt({ pull, state }), FIX_SCHEMA)
    if (!result) return
    const out = readFix(result.output)
    this.step(i, 'Pushing the fix')
    const sha = await this.d.checkouts.commitAndPush(pull, dir, `${out.summary || 'Address review findings'}\n\nPR Relay, round ${state.round}`)
    if (sha) i.headSha = sha
    // From here on `i.main`, not `state`: the person may have changed the reviewers meanwhile.
    const findings = i.main!.findings.map((f): Finding => {
      if (f.status !== 'open') return f
      const a = out.answers.get(f.id)
      return a ? { ...f, status: a.disagree ? 'disputed' : 'fixed', reply: a.reply } : { ...f, reply: 'The agent did not answer this one.' }
    })
    const done: Partial<RelayState> = {
      findings, tests: command ? 'passed' : 'not-run', ...(sha ? { log: logged(i.main!, { at: this.stamp(), who: this.login!, what: 'fixed', round: state.round }) } : {})
    }
    const disputed = findings.filter((f) => f.status === 'disputed' && open.some((o) => o.id === f.id))
    if (disputed.length) return this.askPerson(i, done, disputed[0]!.by, `${this.login}'s agent disagrees with ${count(disputed.length, 'finding')}.`)
    if (!sha) return this.askPerson(i, done, this.login!, `${this.login}'s agent did not change anything.`)
    await this.saveMain(i, { ...askAll({ ...i.main!, ...done }, this.stamp()), id: newId() })
    await this.request(i, i.main!.asked)
    this.tell('info', i, 'Fix pushed', `Next: ${i.main!.asked.map((r) => `${r}'s agent`).join(' and ')}. ${i.title}`)
  }

  /** Runs the agent, and again while the person's own test command fails. Null when a person was asked instead. */
  private async untilTestsPass(i: Item, dir: string, prompt: string, schema: object) {
    let result = await this.runAgent(i, { job: 'fix', dir, prompt, schema })
    const command = this.settings.testCommand.trim()
    for (let attempt = 0; command && rec(result.output).result !== 'not-ours'; attempt++) {
      this.step(i, `Running ${command}`)
      const tests = await this.d.checkouts.runTests(dir, command)
      if (this.stopping.has(i.key)) throw new AgentError('stopped', 'Stopped')
      if (tests.ok) break
      if (attempt >= TEST_RETRIES) {
        await this.askPerson(i, {}, this.login!, `Tests still fail after ${TEST_RETRIES + 1} tries. Nothing was pushed; the changes are in ${this.login}'s separate copy.`)
        return null
      }
      this.step(i, 'Tests failed, trying again')
      result = await this.runAgent(i, { job: 'fix', dir, prompt: testsFailedPrompt(command, tests.output), schema, resume: result.sessionId ?? undefined })
    }
    return result
  }

  /** Failed checks, or a conflict a person wanted solved. What changes is reviewed again. */
  private async repair(i: Item, pull: Pull, dir: string, repair: Repair): Promise<void> {
    let prompt: string
    let files: string[] = []
    if (repair.kind === 'conflict') {
      this.step(i, `Merging ${pull.baseRef}`)
      files = await this.d.checkouts.startMerge(pull, dir)
      prompt = conflictPrompt({ pull, files })
    } else {
      this.step(i, `Reading why ${naming(repair.names)} failed`)
      const now = await this.d.github.checks(pull)
      const failed = await this.failures(pull, now?.list.filter((c) => c.state === 'failed') ?? [])
      // Run again meanwhile, or pushed over: the next look decides.
      if (!failed.length) return this.saveMain(i, { ...i.main!, id: newId(), working: false, turn: 'done', repair: null })
      prompt = checksPrompt({ pull, base: pull.baseRef, failed })
    }
    let reply = ''
    let summary = `Merge ${pull.baseRef}`
    if (repair.kind === 'checks' || files.length) {
      const result = await this.untilTestsPass(i, dir, prompt, REPAIR_SCHEMA)
      if (!result) return
      const out = rec(result.output)
      reply = s(out.reply, 400).replace(/\s+/g, ' ').trim()
      if (repair.kind === 'checks') summary = s(out.summary, 200).replace(/\s+/g, ' ').trim() || `Fix ${naming(repair.names)}`
      if (out.result !== 'fixed') return this.askPerson(i, {}, this.login!, `${this.login}'s agent could not solve ${repair.kind === 'checks' ? `the failure of ${naming(repair.names)}` : 'the conflict'} here. ${reply}`)
      const left = await this.d.checkouts.unresolved(dir, files)
      if (left.length) return this.askPerson(i, {}, this.login!, `${naming(left)} still ${left.length > 1 ? 'have' : 'has'} conflicts after ${this.login}'s agent tried.`)
    }
    this.step(i, 'Pushing the fix')
    const sha = await this.d.checkouts.commitAndPush(pull, dir, `${summary}\n\nPR Relay`)
    if (!sha) return this.askPerson(i, {}, this.login!, `${this.login}'s agent did not change anything. ${reply}`)
    i.headSha = sha
    const now = this.stamp()
    const main = { ...i.main!, tests: this.settings.testCommand.trim() ? 'passed' as const : 'not-run' as const, log: logged(i.main!, { at: now, who: this.login!, what: 'fixed', round: i.main!.round }) }
    await this.saveMain(i, { ...askAll(main, now), id: newId() })
    await this.request(i, i.main!.asked)
    this.tell('info', i, repair.kind === 'checks' ? `Fix for ${naming(repair.names)} pushed` : 'Conflict resolved and pushed', `Next: ${i.main!.asked.map((r) => `${r}'s agent`).join(' and ')} look${i.main!.asked.length > 1 ? '' : 's'} at it. ${i.title}`)
  }

  private async askPerson(i: Item, change: Partial<RelayState>, who: string, why: string): Promise<void> {
    await this.saveMain(i, { ...i.main!, ...change, id: newId(), working: false, turn: 'person', ask: { who, why } })
    this.tell('you', i, `${this.isMe(who) ? 'Needs you' : `Needs ${who}`}: ${i.title}`, why)
  }

  // What the person can do from the panel.

  async send(ref: PullRef, reviewer: string, focus: string): Promise<void> {
    this.settings = await this.d.settings()
    this.login ??= await this.d.github.me()
    const i = await this.refresh(ref)
    if (!this.isMine(i) && i.pullState === 'open') throw new Error('Add this pull request by its link first')
    if (this.running.has(i.key) || i.state?.working || i.state?.reviews.some((r) => r.status === 'working')) throw new Error('An agent is working on it right now')
    // First, so that a teammate GitHub refuses leaves no hand-off behind.
    await this.askFirst(i, reviewer)
    const text = focus.trim().slice(0, 600)
    i.hold = null
    i.run = null
    await this.saveMain(i, newState({ author: this.login, reviewers: [reviewer], focus: text ? [{ by: this.login, text }] : [], now: this.stamp() }))
    this.tell('info', i, `Sent to ${reviewer}`, i.title)
  }

  /** Only the author's laptop writes the status, so only they choose who reviews. */
  async changeReviewer(key: string, change: { add?: string; remove?: string }): Promise<void> {
    const i = this.item(key)
    if (!this.running.has(key)) await this.refresh(i)
    const { add, remove } = change
    const known = (l: string) => i.main!.reviewers.some((r) => sameLogin(r, l))
    if (!i.main || i.pullState !== 'open') throw new Error('This pull request is not in the relay any more')
    if (!this.isMe(i.main.author)) throw new Error(`Only ${i.main.author} can change who reviews`)
    if (remove && !known(remove)) throw new Error(`${remove} does not review this pull request`)
    if (add && known(add)) throw new Error(`${add} reviews it already`)
    if (add && !remove && i.main.reviewers.length >= MAX_REVIEWERS) throw new Error(`${MAX_REVIEWERS} reviewers are the most`)
    if (!add && !remove) throw new Error('Type the GitHub username of a teammate')
    if (!add && i.main.reviewers.length === 1) throw new Error('Somebody has to review it. Change the reviewer instead')
    if (add) await this.askFirst(i, add)
    await this.saveMain(i, changeReviewers(i.main, change, this.stamp()))
    // Without the one everybody waited for, the turn may be over.
    if (!this.running.has(key)) await this.keep(i)
    if (remove) await this.d.github.cancelRequest(i, remove).catch(() => {})
    this.tell('info', i, add && remove ? `${add} reviews instead of ${remove}` : add ? `${add} reviews too` : `${remove} is off this review`, i.title)
    this.consider(i)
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
    this.collisions = []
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
    if (this.unread(i)) {
      i.forced = true
      void this.refresh(i).then(() => { i.hold = null; this.consider(i) }).catch((e) => this.holdBack(i, 'error', errorText(e))).finally(() => { if (!this.running.has(key)) i.forced = false })
      return
    }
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
      // Saved with the agent's result, or by the next change to the comment.
      const a = this.myAnswer(i)
      if (i.run?.job === 'review' && a && i.main) a.focus = [...a.focus, { turn: i.main.id, text: clean }].slice(-10)
      else i.main?.focus.push({ by: this.login!, text: clean })
      if (i.main) i.state = merge(i.main, i.answers)
      this.touch()
      return 'now'
    }
    i.pendingFocus = [...i.pendingFocus, clean].slice(-5)
    this.touch()
    return 'next'
  }
  /** A person settles what the agents could not. */
  async decide(key: string, choice: Choice, note: string): Promise<void> {
    const i = await this.refresh(this.item(key))
    const s = i.state
    if (!s || !i.main || s.turn !== 'person' || i.pullState !== 'open') throw new Error('Nothing is waiting for a decision here any more')
    if (choice === 'fix' && !s.repair && !s.findings.some((f) => f.status !== 'fixed')) throw new Error('There is nothing left to fix')
    const text = note.trim().slice(0, 600)
    if (this.isMe(s.author)) {
      const next = settle(s, this.login!, choice, text, this.stamp())
      await this.saveMain(i, { ...next, id: newId() })
      if (next.turn === 'reviewer') await this.request(i, next.asked)
    } else {
      // The author's laptop writes it into the status comment when it sees this.
      const mine = this.myAnswer(i) ?? newAnswer(this.login!, '')
      await this.saveAnswer(i, { ...mine, decision: { turn: s.id, choice, note: text } })
      i.forced = choice === 'review'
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
