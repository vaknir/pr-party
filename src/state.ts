// What the laptops share, in comments on the pull request. People read the Markdown, PR Party reads
// the JSON hidden in it. Everything parsed here was written by somebody else, so it is validated.
//
// GitHub cannot tell two laptops that they edit one comment at the same moment, so every comment has
// one writer: the author's laptop keeps the status comment, and each reviewer's laptop keeps its own
// answer. `merge` turns them into the same picture on every laptop, also while the author's is closed.

export type Severity = 'blocker' | 'major' | 'minor'
export type Finding = {
  id: string
  /** The reviewer who raised it, or who took over from them. Only they can call it resolved. */
  by: string
  severity: Severity
  title: string
  detail: string
  file: string | null
  line: number | null
  status: 'open' | 'fixed' | 'disputed'
  reply: string
}
export type Focus = { by: string; text: string }
/** Who has to act: the reviewers, the author's side, a person, or nobody. */
export type Turn = 'reviewer' | 'author' | 'person' | 'done'
export type RelayState = {
  v: 2
  /** Changes with every turn, so an answer to an earlier turn is never taken for this one. */
  id: string
  author: string
  reviewers: string[]
  /** Whose review this turn waits for. */
  asked: string[]
  round: number
  maxRounds: number
  turn: Turn
  /** The author's agent is at work. */
  working: boolean
  /** With turn `person`: who is asked, and why. */
  ask: { who: string; why: string } | null
  focus: Focus[]
  checked: string[]
  notChecked: string[]
  findings: Finding[]
  summary: string
  /** Whether the author's side ran the project's tests on the latest fix. */
  tests: 'passed' | 'not-run'
  /** The commit the last review looked at. */
  reviewedSha: string | null
  /** Not a finding but something GitHub says: failed checks, or a conflict with the base branch. */
  repair: Repair | null
  /** How often the agent has tried that since a person last decided. */
  repairs: number
  /** The commit whose failed checks or conflict a person has taken on. */
  waived: string | null
  log: Step[]
  updatedAt: string
}
export type Repair = { kind: 'checks' | 'conflict'; sha: string; names: string[] }
/** What happened, for people. Nothing is decided from it. */
export type Step = { at: string; who: string; what: 'asked' | 'started' | 'reviewed' | 'fixing' | 'fixed' | 'removed' | 'decided'; round: number }
export type Result = {
  turn: string
  startedAt: string
  finishedAt: string
  summary: string
  checked: string[]
  notChecked: string[]
  findings: Finding[]
  earlier: { id: string; resolved: boolean; note: string }[]
  sha: string
}
export type Choice = 'fix' | 'review' | 'done'
/** A reviewer's own comment. */
export type Answer = {
  v: 2
  reviewer: string
  /** The turn their agent is working on now. */
  working: string | null
  startedAt: string
  result: Result | null
  decision: { turn: string; choice: Choice; note: string } | null
  focus: { turn: string; text: string }[]
  updatedAt: string
}
export type Review = { login: string; status: 'waiting' | 'working' | 'finished' | 'next'; open: number; /** When this status began, if known. */ since: string | null }
export type View = RelayState & { reviews: Review[] }

export const MAX_ROUNDS = 3
export const MAX_REVIEWERS = 5
// The hidden marks keep the plugin's first name, PR Relay, so old and new versions understand each other.
const STATUS = '<!-- pr-relay:v2 '
const ANSWER = '<!-- pr-relay-answer:v2 '
const STATUS_V1 = '<!-- pr-relay:v1 '
const CLOSE = ' -->'
/** GitHub takes 65,536 characters. */
const MAX_COMMENT = 60_000

export const newId = (): string => Math.random().toString(36).slice(2, 10).padEnd(8, '0')
export function newState(input: { author: string; reviewers: string[]; focus: Focus[]; now: string }): RelayState {
  return {
    v: 2, id: newId(), author: input.author, reviewers: [...input.reviewers], asked: [...input.reviewers], round: 1, maxRounds: MAX_ROUNDS,
    turn: 'reviewer', working: false, ask: null, focus: input.focus, checked: [], notChecked: [],
    findings: [], summary: '', tests: 'not-run', reviewedSha: null, repair: null, repairs: 0, waived: null, updatedAt: input.now,
    log: input.reviewers.map((who) => ({ at: input.now, who, what: 'asked', round: 1 }))
  }
}
export const newAnswer = (reviewer: string, now: string): Answer => ({ v: 2, reviewer, working: null, startedAt: '', result: null, decision: null, focus: [], updatedAt: now })

const MAX_STEPS = 80
/** The same step can reach a laptop twice, from an answer and from the status comment. */
export const logged = (s: RelayState, ...steps: Step[]): Step[] =>
  [...s.log, ...steps.filter((n) => n.at && !s.log.some((o) => o.at === n.at && o.what === n.what && o.who === n.who))].slice(-MAX_STEPS)
const has = (list: string[], login: string): boolean => list.some((l) => sameLogin(l, login))
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** All asked reviewers have answered: put their results together and see whose turn it is. */
export function collect(s: RelayState, results: { login: string; result: Result }[]): RelayState {
  const many = s.reviewers.length > 1
  const all = results.length === s.reviewers.length
  const sign = (login: string) => (t: string) => (many ? `${t} (${login})` : t)
  const verdicts = new Map(results.flatMap(({ login, result }) => result.earlier.map((e) => [`${login.toLowerCase()} ${e.id}`, e] as const)))
  const earlier = s.findings.map((f): Finding => {
    if (!results.some((r) => sameLogin(r.login, f.by))) return f
    const v = verdicts.get(`${f.by.toLowerCase()} ${f.id}`)
    if (!v) return f.status === 'fixed' ? { ...f, status: 'open', reply: 'The reviewer did not confirm this fix.' } : f
    return { ...f, status: v.resolved ? 'fixed' : f.status === 'disputed' ? 'disputed' : 'open', reply: v.note || f.reply }
  })
  const out: RelayState = {
    ...s, id: `${s.id}c`, working: false, ask: null, repair: null,
    findings: [...earlier, ...results.flatMap((r) => r.result.findings)].slice(-60),
    // Somebody added at the end looks alone: what the others checked still counts.
    checked: [...(all ? [] : s.checked), ...results.flatMap(({ login, result }) => result.checked.map(sign(login)))],
    notChecked: [...(all ? [] : s.notChecked), ...results.flatMap(({ login, result }) => result.notChecked.map(sign(login)))],
    summary: results.map(({ login, result }) => (many && result.summary ? `${login}: ${result.summary}` : result.summary)).filter(Boolean).join(' ').slice(0, 3000) || s.summary,
    reviewedSha: results[0]?.result.sha ?? s.reviewedSha,
    log: logged(s, ...results.flatMap(({ login, result }): Step[] => [
      { at: result.startedAt, who: login, what: 'started', round: s.round }, { at: result.finishedAt, who: login, what: 'reviewed', round: s.round }
    ]).sort((a, b) => (a.at < b.at ? -1 : 1)))
  }
  if (results.length) {
    const [list, line] = s.tests === 'passed' ? [out.checked, `Tests passed after ${s.author}'s fix`] : [out.notChecked, 'Tests: nobody ran them for this round']
    if (!list.includes(line)) list.push(line)
  }
  const disputed = out.findings.filter((f) => f.status === 'disputed')
  const open = out.findings.filter((f) => counts(f, s.round))
  if (disputed.length) Object.assign(out, { turn: 'person', ask: { who: disputed[0]!.by, why: `The agents disagree on ${count(disputed.length, 'finding')}.` } })
  else if (!open.length) out.turn = 'done'
  else if (s.round >= s.maxRounds) Object.assign(out, { turn: 'person', ask: { who: s.author, why: `${count(open.length, 'finding')} still open after ${s.round} rounds.` } })
  else out.turn = 'author'
  return out
}
/** After the first round only real problems keep the loop going; small ones are left as comments. */
const counts = (f: Finding, round: number) => f.status === 'open' && (round === 1 || f.severity !== 'minor')

/** A person settles what the agents could not. */
export function settle(s: RelayState, who: string, choice: Choice, note: string, at: string): RelayState {
  const out: RelayState = { ...s, id: `${s.id}d`, ask: null, working: false, log: logged(s, { at, who, what: 'decided', round: s.round }), focus: note ? [...s.focus, { by: who, text: note }] : s.focus }
  if (choice === 'done') return { ...out, turn: 'done', repair: null, waived: s.repair?.sha ?? s.waived }
  if (choice === 'fix' && s.repair) return { ...out, turn: 'author', repairs: 0 }
  if (choice === 'fix') {
    out.findings = s.findings.map((f) => (f.status === 'disputed' ? { ...f, status: 'open', reply: `${who} decided this should be fixed.` } : f))
    return { ...out, turn: 'author', maxRounds: Math.max(s.maxRounds, s.round + 1) }
  }
  out.findings = s.findings.map((f) => (f.status === 'disputed' ? { ...f, status: 'fixed', reply: `${who} accepted the author's answer.` } : f))
  return askAll(out, at)
}
/** The next round: every reviewer looks at the new code. */
export function askAll(s: RelayState, at: string, asked = s.reviewers): RelayState {
  const round = s.round + 1
  return {
    ...s, turn: 'reviewer', working: false, ask: null, repair: null, round, maxRounds: Math.max(s.maxRounds, round), asked: [...asked],
    log: logged(s, ...asked.map((who): Step => ({ at, who, what: 'asked', round })))
  }
}

/** Takes a reviewer off, puts one on, or both at once: then the new one takes over the old one's findings. */
export function changeReviewers(s: RelayState, change: { add?: string; remove?: string }, at: string): RelayState {
  const { add, remove } = change
  const out: RelayState = { ...s, reviewers: s.reviewers.flatMap((r) => (remove && sameLogin(r, remove) ? (add ? [add] : []) : [r])) }
  if (add && !has(out.reviewers, add)) out.reviewers.push(add)
  if (!out.reviewers.length) throw new Error('Somebody has to review it. Change the reviewer instead')
  if (remove) {
    const heir = add ?? out.reviewers[0]!
    out.log = logged(out, { at, who: remove, what: 'removed', round: s.round })
    out.asked = s.asked.filter((r) => !sameLogin(r, remove))
    out.findings = s.findings.map((f) => (sameLogin(f.by, remove) ? { ...f, by: heir } : f))
    if (s.ask && sameLogin(s.ask.who, remove)) out.ask = { ...s.ask, who: heir }
  }
  if (s.turn === 'reviewer') {
    if (add) { out.asked = [...out.asked, add]; out.log = logged(out, { at, who: add, what: 'asked', round: s.round }) }
    if (!out.asked.length) return collect(out, [])
  } else if (s.turn === 'done' && add) {
    // Only the new one has to look; the others have nothing left to raise.
    return { ...askAll(out, at, [add]), id: newId(), maxRounds: Math.max(s.maxRounds, s.round + 2) }
  }
  return out
}

/** The one picture: the status comment, moved on by whatever the reviewers have answered since. */
export function merge(main: RelayState, all: Answer[]): View {
  const answers = all.filter((a) => has(main.reviewers, a.reviewer))
  const of = (login: string) => answers.find((a) => sameLogin(a.reviewer, login))
  let s: RelayState = { ...main, focus: [...main.focus] }
  for (const a of answers) for (const f of a.focus) {
    if (f.turn === main.id && !s.focus.some((x) => x.text === f.text && sameLogin(x.by, a.reviewer))) s.focus.push({ by: a.reviewer, text: f.text })
  }
  if (s.turn === 'reviewer') {
    const results = s.asked.map((login) => ({ login, result: of(login)?.result ?? null })).filter((r): r is { login: string; result: Result } => r.result?.turn === main.id)
    if (results.length === s.asked.length) s = collect(s, results)
    else s.log = logged(s, ...answers.flatMap((a): Step[] => {
      const at = (what: Step['what'], time: string): Step => ({ at: time, who: a.reviewer, what, round: s.round })
      return a.working === s.id ? [at('started', a.startedAt)] : a.result?.turn === s.id ? [at('started', a.result.startedAt), at('reviewed', a.result.finishedAt)] : []
    }).sort((x, y) => (x.at < y.at ? -1 : 1)))
  }
  if (s.turn === 'person') {
    const first = answers.filter((a) => a.decision?.turn === s.id).sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1))[0]
    if (first) s = settle(s, first.reviewer, first.decision!.choice, first.decision!.note, first.updatedAt)
  }
  const reviews = s.reviewers.map((login): Review => {
    const a = of(login)
    const open = s.findings.filter((f) => sameLogin(f.by, login) && f.status !== 'fixed').length
    const last = (...what: Step['what'][]) => [...s.log].reverse().find((x) => sameLogin(x.who, login) && what.includes(x.what))?.at ?? null
    if (!has(s.asked, login) && s.turn !== 'reviewer' && s.turn !== 'done') return { login, open, status: 'next', since: null }
    if (s.turn !== 'reviewer' || !has(s.asked, login)) return { login, open, status: 'finished', since: last('reviewed') }
    if (a?.result?.turn === s.id) return { login, open: a.result.findings.length, status: 'finished', since: a.result.finishedAt || null }
    if (a?.working === s.id) return { login, open, status: 'working', since: a.startedAt || null }
    return { login, open, status: 'waiting', since: last('asked') }
  })
  return { ...s, reviews }
}

export const isRelayComment = (body: string): boolean => body.startsWith('<!-- pr-relay')
export const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** Agent text goes into a comment as plain text: no pings, no HTML, no Markdown structure. */
export function plain(text: string, max = 400): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const cut = flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
  return cut
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/@/g, '@\u200b')
    .replace(/([\\`*_[\]#|~!])/g, '\\$1')
}

const names = (list: string[], write = (l: string) => plain(l)) => list.map(write).join(list.length === 2 ? ' and ' : ', ')

function headline(s: View): string {
  if (s.turn === 'done') return `**Done.** ${s.reviewers.length > 1 ? 'Nobody\u2019s agent has' : `${plain(s.reviewers[0]!)}'s agent has nothing`}${s.reviewers.length > 1 ? ' anything' : ''} left to raise. A person merges, once the checks pass.`
  if (s.turn === 'person') return `**Needs a person: ${plain(s.ask?.who ?? s.author)}.** ${plain(s.ask?.why ?? '')}`
  // Checked logins, so real mentions: GitHub tells a teammate who does not have PR Party too.
  if (s.turn === 'author') return s.working ? `**${plain(s.author)}'s agent is fixing${s.repair ? (s.repair.kind === 'checks' ? ' a failed check' : ' a merge conflict') : ''}**` : `**Your turn: @${s.author}**`
  const waiting = s.reviews.filter((r) => r.status === 'waiting').map((r) => r.login)
  const working = s.reviews.filter((r) => r.status === 'working').map((r) => r.login)
  return [working.length && `**${names(working, (l) => `${plain(l)}'s`)} ${working.length > 1 ? 'agents are' : 'agent is'} reviewing**`, waiting.length && `**Your turn: ${names(waiting, (l) => `@${l}`)}**`].filter(Boolean).join('\n')
}
export function reviewText(r: Review): string {
  if (r.status === 'waiting') return 'not started'
  if (r.status === 'working') return 'reviewing'
  if (r.status === 'next') return r.open ? `${count(r.open, 'finding')} open` : 'reviews in the next round'
  return r.open ? `${count(r.open, 'finding')} open` : 'nothing left to raise'
}

/** The same content always gives the same text, so an unchanged comment is not written again. */
const sorted = (_key: string, v: unknown): unknown =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v
/** `<`, `>` and `-` are escaped so nothing inside the JSON can end the HTML comment early. */
const hide = (open: string, value: object): string =>
  `${open}${JSON.stringify(value, sorted).replace(/[<>-]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}${CLOSE}`
/** Long explanations are shortened before a comment gets too long for GitHub. They are in the review itself too. */
function fitting(render: (max: number) => string): string {
  for (const max of [3000, 1200, 500, 150]) { const body = render(max); if (body.length <= MAX_COMMENT) return body }
  return render(0)
}
const trim = (max: number) => (f: Finding): Finding => ({ ...f, detail: f.detail.slice(0, max), reply: f.reply.slice(0, max) })

export function renderComment(s: View): string {
  const { reviews: _derived, ...state } = s
  const lines = [`**PR Party** · Round ${s.round} of ${s.maxRounds}`, '', headline(s)]
  const list = (title: string, items: string[]) => {
    if (items.length) lines.push('', `**${title}**`, ...items.map((i) => `- ${plain(i, 240)}`))
  }
  if (s.reviewers.length > 1) list('Reviewers', s.reviews.map((r) => `${r.login}: ${reviewText(r)}`))
  list('Focus', s.focus.map((f) => `${f.text} (${f.by})`))
  if (s.turn === 'reviewer' && s.round === 1 && s.reviews.every((r) => r.status === 'waiting')) {
    lines.push('', `${plain(s.author)} sent this for review. Without PR Party, review it as you always do.`)
  }
  if (s.findings.length) {
    lines.push('', '**Findings**')
    for (const f of s.findings) {
      const where = f.file ? ` (${plain(f.file)}${f.line ? `:${f.line}` : ''})` : ''
      lines.push(`- ${f.status === 'open' ? 'Open' : f.status === 'fixed' ? 'Fixed' : 'Disputed'}: ${plain(f.title, 200)}${where}`)
    }
  }
  list('Checked', s.checked)
  list('Not checked', s.notChecked)
  return fitting((max) => `${hide(STATUS, { ...state, findings: s.findings.map(trim(max)) })}\n${lines.join('\n')}`)
}
export function renderAnswer(a: Answer): string {
  const line = a.working ? 'Reviewing now' : a.decision ? 'Decision made' : a.result ? (a.result.findings.length ? `Review finished: ${count(a.result.findings.length, 'new finding')}` : 'Review finished: nothing new to raise') : 'Not started'
  return fitting((max) => `${hide(ANSWER, a.result ? { ...a, result: { ...a.result, findings: a.result.findings.map(trim(max)) } } : a)}\n**PR Party** · ${plain(a.reviewer)}'s agent\n\n${line}. See the status comment for whose turn it is.`)
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')
const int = (v: unknown, min: number, max: number): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 40).map((x) => x.slice(0, 400)) : []
const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
export const LOGIN = /^[a-z\d](?:[a-z\d_-]{0,99})(?:\[bot\])?$/i

export function parseFinding(v: unknown, index: number): Finding | null {
  const f = rec(v)
  const title = str(f.title, 300)
  if (!title) return null
  const severity = f.severity === 'blocker' || f.severity === 'major' ? f.severity : 'minor'
  const status = f.status === 'fixed' || f.status === 'disputed' ? f.status : 'open'
  return {
    id: str(f.id, 80) || `f${index + 1}`, by: str(f.by, 100), severity, title, detail: str(f.detail, 3000),
    file: str(f.file, 400) || null, line: int(f.line, 1, 10_000_000), status, reply: str(f.reply, 1500)
  }
}
const findings = (v: unknown): Finding[] => (Array.isArray(v) ? v : []).slice(0, 60).map(parseFinding).filter((f): f is Finding => f !== null)
const logins = (v: unknown): string[] => strings(v).filter((l) => LOGIN.test(l)).slice(0, MAX_REVIEWERS)
const ID = /^[\w-]{1,40}$/
const WHAT = new Set<string>(['asked', 'started', 'reviewed', 'fixing', 'fixed', 'removed', 'decided'])
const date = (v: unknown) => (Number.isNaN(Date.parse(str(v, 40))) ? '' : new Date(str(v, 40)).toISOString())
const shaOf = (v: unknown) => { const sha = str(v, 64); return /^[0-9a-f]{7,64}$/.test(sha) ? sha : null }
const repairOf = (v: unknown): Repair | null => {
  const r = rec(v)
  const sha = shaOf(r.sha)
  return sha && (r.kind === 'checks' || r.kind === 'conflict') ? { kind: r.kind, sha, names: strings(r.names) } : null
}
function hidden(body: string, open: string): Record<string, unknown> | null {
  if (!body.startsWith(open)) return null
  const end = body.indexOf(CLOSE)
  try { return end < 0 ? null : rec(JSON.parse(body.slice(open.length, end))) } catch { return null }
}

/** Null when the comment is not a status, or is damaged: a comment we cannot read never starts an agent. */
export function parseComment(body: string): (RelayState & { old?: true }) | null {
  const old = body.startsWith(STATUS_V1)
  const raw = hidden(body, old ? STATUS_V1 : STATUS)
  if (!raw || raw.v !== (old ? 1 : 2)) return null
  const author = str(raw.author, 100)
  const reviewers = old ? logins([raw.reviewer]) : logins(raw.reviewers)
  const round = int(raw.round, 1, 50)
  const maxRounds = int(raw.maxRounds, 1, 50)
  const turn = raw.turn
  const id = old ? `v1-${round}-${String(turn)}` : str(raw.id, 41)
  if (!LOGIN.test(author) || !reviewers.length || !round || !maxRounds || !ID.test(id)) return null
  if (turn !== 'reviewer' && turn !== 'author' && turn !== 'person' && turn !== 'done') return null
  const asked = old ? reviewers : logins(raw.asked).filter((l) => has(reviewers, l))
  if (turn === 'reviewer' && !asked.length) return null
  const ask = rec(raw.ask)
  return {
    v: 2, id, author, reviewers, asked, round, maxRounds, turn, working: raw.working === true && !(old && turn === 'reviewer'),
    ask: turn === 'person' ? { who: str(ask.who, 100) || author, why: str(ask.why, 600) } : null,
    focus: (Array.isArray(raw.focus) ? raw.focus : []).slice(0, 20)
      .map((f) => ({ by: str(rec(f).by, 100), text: str(rec(f).text, 600) })).filter((f) => f.text),
    checked: strings(raw.checked), notChecked: strings(raw.notChecked),
    findings: findings(raw.findings).map((f) => (has(reviewers, f.by) ? f : { ...f, by: reviewers[0]! })),
    summary: str(raw.summary, 3000), tests: raw.tests === 'passed' ? 'passed' : 'not-run', reviewedSha: shaOf(raw.reviewedSha),
    repair: repairOf(raw.repair), repairs: int(raw.repairs, 0, 50) ?? 0, waived: shaOf(raw.waived),
    log: (Array.isArray(raw.log) ? raw.log : []).slice(-MAX_STEPS).map((x) => rec(x)).filter((x) => LOGIN.test(str(x.who, 100)) && WHAT.has(str(x.what, 20)) && date(x.at))
      .map((x) => ({ at: date(x.at), who: str(x.who, 100), what: x.what as Step['what'], round: int(x.round, 1, 50) ?? 1 })),
    updatedAt: str(raw.updatedAt, 40), ...(old ? { old: true as const } : {})
  }
}
export function parseAnswer(body: string): Answer | null {
  const raw = hidden(body, ANSWER)
  const reviewer = str(raw?.reviewer, 100)
  if (!raw || raw.v !== 2 || !LOGIN.test(reviewer)) return null
  const r = rec(raw.result)
  const d = rec(raw.decision)
  const turn = (v: unknown) => { const id = str(v, 41); return ID.test(id) ? id : null }
  const sha = shaOf(r.sha)
  return {
    v: 2, reviewer, working: turn(raw.working), startedAt: date(raw.startedAt), updatedAt: str(raw.updatedAt, 40),
    result: turn(r.turn) && sha ? {
      turn: turn(r.turn)!, sha, startedAt: date(r.startedAt), finishedAt: date(r.finishedAt), summary: str(r.summary, 1500), checked: strings(r.checked), notChecked: strings(r.notChecked),
      findings: findings(r.findings).map((f) => ({ ...f, by: reviewer, status: 'open' as const })),
      earlier: (Array.isArray(r.earlier) ? r.earlier : []).slice(0, 60).map((e) => ({ id: str(rec(e).id, 80), resolved: rec(e).resolved === true, note: str(rec(e).note, 1500) }))
    } : null,
    decision: turn(d.turn) && (d.choice === 'fix' || d.choice === 'review' || d.choice === 'done') ? { turn: turn(d.turn)!, choice: d.choice, note: str(d.note, 600) } : null,
    focus: (Array.isArray(raw.focus) ? raw.focus : []).slice(0, 10).map((f) => ({ turn: str(rec(f).turn, 41), text: str(rec(f).text, 600) })).filter((f) => f.text)
  }
}
/** The time inside one of our comments, to recognise it again. */
export const stampOf = (body: string): string | null => (parseComment(body) ?? parseAnswer(body))?.updatedAt ?? null
