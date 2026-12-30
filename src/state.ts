// The status comment: the one thing two laptops share. People read the Markdown, PR Relay reads
// the JSON hidden in it. Everything parsed here was written by somebody else, so it is validated.

export type Severity = 'blocker' | 'major' | 'minor'
export type Finding = {
  id: string
  severity: Severity
  title: string
  detail: string
  file: string | null
  line: number | null
  status: 'open' | 'fixed' | 'disputed'
  reply: string
}
export type Focus = { by: string; text: string }
/** Who has to act: the reviewer's side, the author's side, a person, or nobody. */
export type Turn = 'reviewer' | 'author' | 'person' | 'done'
export type RelayState = {
  v: 1
  author: string
  reviewer: string
  round: number
  maxRounds: number
  turn: Turn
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
  updatedAt: string
}

export const MAX_ROUNDS = 3
const OPEN = '<!-- pr-relay:v1 '
const CLOSE = ' -->'

export function newState(input: { author: string; reviewer: string; focus: Focus[]; now: string }): RelayState {
  return {
    v: 1, author: input.author, reviewer: input.reviewer, round: 1, maxRounds: MAX_ROUNDS,
    turn: 'reviewer', working: false, ask: null, focus: input.focus, checked: [], notChecked: [],
    findings: [], summary: '', tests: 'not-run', reviewedSha: null, updatedAt: input.now
  }
}

export const isRelayComment = (body: string): boolean => body.startsWith(OPEN)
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

export function whoseTurn(s: RelayState): string {
  if (s.turn === 'reviewer') return s.reviewer
  if (s.turn === 'author') return s.author
  if (s.turn === 'person') return s.ask?.who ?? s.author
  return ''
}

function headline(s: RelayState): string {
  if (s.turn === 'done') return `**Done.** ${plain(s.reviewer)}'s agent has nothing left to raise. A person merges.`
  if (s.turn === 'person') return `**Needs a person: ${plain(whoseTurn(s))}.** ${plain(s.ask?.why ?? '')}`
  // A checked login, so a real mention: GitHub tells a teammate who does not have PR Relay too.
  if (!s.working) return `**Your turn: @${whoseTurn(s)}**`
  const who = plain(whoseTurn(s))
  return s.turn === 'reviewer' ? `**${who}'s agent is reviewing**` : `**${who}'s agent is fixing**`
}

export function renderComment(s: RelayState): string {
  // `<`, `>` and `-` are escaped so nothing inside the JSON can end the HTML comment early.
  const json = JSON.stringify(s).replace(/[<>-]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
  const lines = [`${OPEN}${json}${CLOSE}`, `**PR Relay** · Round ${s.round} of ${s.maxRounds}`, '', headline(s)]
  const list = (title: string, items: string[]) => {
    if (items.length) lines.push('', `**${title}**`, ...items.map((i) => `- ${plain(i, 240)}`))
  }
  list('Focus', s.focus.map((f) => `${f.text} (${f.by})`))
  if (s.turn === 'reviewer' && s.round === 1 && !s.working) lines.push('', `${plain(s.author)} sent this for review. Without PR Relay, review it as you always do.`)
  if (s.findings.length) {
    lines.push('', '**Findings**')
    for (const f of s.findings) {
      const where = f.file ? ` (${plain(f.file)}${f.line ? `:${f.line}` : ''})` : ''
      lines.push(`- ${f.status === 'open' ? 'Open' : f.status === 'fixed' ? 'Fixed' : 'Disputed'}: ${plain(f.title, 200)}${where}`)
    }
  }
  list('Checked', s.checked)
  list('Not checked', s.notChecked)
  return lines.join('\n')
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
    id: str(f.id, 40) || `f${index + 1}`, severity, title, detail: str(f.detail, 3000),
    file: str(f.file, 400) || null, line: int(f.line, 1, 10_000_000), status, reply: str(f.reply, 1500)
  }
}

/** Null when the comment is not ours, or is damaged: a comment we cannot read never starts an agent. */
export function parseComment(body: string): RelayState | null {
  if (!isRelayComment(body)) return null
  const end = body.indexOf(CLOSE)
  if (end < 0) return null
  let raw: Record<string, unknown>
  try { raw = rec(JSON.parse(body.slice(OPEN.length, end))) } catch { return null }
  const author = str(raw.author, 100)
  const reviewer = str(raw.reviewer, 100)
  const round = int(raw.round, 1, 50)
  const maxRounds = int(raw.maxRounds, 1, 50)
  const turn = raw.turn
  if (raw.v !== 1 || !LOGIN.test(author) || !LOGIN.test(reviewer) || !round || !maxRounds) return null
  if (turn !== 'reviewer' && turn !== 'author' && turn !== 'person' && turn !== 'done') return null
  const ask = rec(raw.ask)
  const sha = str(raw.reviewedSha, 64)
  return {
    v: 1, author, reviewer, round, maxRounds, turn, working: raw.working === true,
    ask: turn === 'person' ? { who: str(ask.who, 100) || author, why: str(ask.why, 600) } : null,
    focus: (Array.isArray(raw.focus) ? raw.focus : []).slice(0, 10)
      .map((f) => ({ by: str(rec(f).by, 100), text: str(rec(f).text, 600) })).filter((f) => f.text),
    checked: strings(raw.checked), notChecked: strings(raw.notChecked),
    findings: (Array.isArray(raw.findings) ? raw.findings : []).slice(0, 40)
      .map(parseFinding).filter((f): f is Finding => f !== null),
    summary: str(raw.summary, 1500), tests: raw.tests === 'passed' ? 'passed' : 'not-run', reviewedSha: /^[0-9a-f]{7,64}$/.test(sha) ? sha : null,
    updatedAt: str(raw.updatedAt, 40)
  }
}
