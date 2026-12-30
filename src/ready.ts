// "Ready to merge" means more than "the agents are done": the checks passed on the newest commit
// and it merges. This decides which of these is true, from what GitHub says. It guesses nothing.

export type Check = { name: string; state: 'passed' | 'failed' | 'running'; /** Its number, for reading the log. */ id: number | null; url: string | null; required: boolean }
export type Checks = {
  list: Check[]
  /** Required by the branch, but not there yet. */
  awaited: string[]
  /** Part of the answer was refused, so a failure could be hidden. */
  partial: boolean
}
export type Gate = {
  sha: string
  /** When this commit was first seen here. */
  since: number
  status: 'ready' | 'waiting' | 'failed' | 'conflict' | 'changed' | 'unknown'
  /** For people, one sentence. */
  text: string
  checks: Check[]
}

/** Checks can take a moment to appear after a push. */
const APPEAR_MS = 90_000
/** One check that never ends must not hide that others have failed. */
const PATIENCE_MS = 20 * 60_000
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
export const naming = (list: string[]): string => (list.length > 3 ? `${list.slice(0, 2).join(', ')} and ${list.length - 2} more` : list.join(list.length === 2 ? ' and ' : ', '))

export function judge(i: { sha: string; reviewedSha: string | null; mergeable: boolean | null; base: string; checks: Checks | null; since: number; now: number }): Gate {
  const list = i.checks?.list ?? []
  const of = (state: Check['state']) => list.filter((c) => c.state === state).map((c) => c.name)
  const waited = i.now - i.since
  const gate = (status: Gate['status'], text: string): Gate => ({ sha: i.sha, since: i.since, status, text, checks: list })
  if (i.reviewedSha && i.sha !== i.reviewedSha) return gate('changed', 'The last review did not see them.')
  if (i.mergeable === false) return gate('conflict', `It conflicts with ${i.base}.`)
  const failed = of('failed')
  const running = of('running')
  if (failed.length && (!running.length || waited > PATIENCE_MS)) return gate('failed', `${naming(failed)} failed.`)
  if (running.length) return gate('waiting', `${failed.length ? `${naming(failed)} failed. ` : ''}Waiting for ${naming(running)}.`)
  if (i.checks?.awaited.length) return gate('waiting', `${naming(i.checks.awaited)} ${i.checks.awaited.length > 1 ? 'have' : 'has'} not started.`)
  if (!i.checks) return gate('unknown', 'PR Party cannot read the checks here. Look at them before you merge.')
  if (i.checks.partial) return gate('unknown', 'GitHub let PR Party read only some of the checks. Look at them before you merge.')
  if (i.mergeable === null) return waited < 2 * APPEAR_MS ? gate('waiting', `Waiting to hear whether it merges into ${i.base}.`) : gate('unknown', `GitHub does not say whether it merges into ${i.base}. Look before you merge.`)
  if (!list.length) return waited < APPEAR_MS ? gate('waiting', 'Looking for checks on the newest commit.') : gate('ready', `Reviewed, and it merges into ${i.base}. This pull request has no checks.`)
  return gate('ready', `Reviewed, ${count(list.length, 'check')} passed, and it merges into ${i.base}.`)
}

/** The part of a long log that says what went wrong: the lines around each error, else the end. */
export function tellingPart(log: string, max = 14_000): string {
  const lines = log.replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, '').split(/\r?\n/).map((l) => l.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /, ''))
  const keep = new Set<number>()
  lines.forEach((l, n) => { if (/##\[error\]|\berror\b|not ok |FAIL|✖|✕|Traceback|panicked/i.test(l)) for (let k = Math.max(0, n - 6); k <= n + 14; k++) keep.add(k) })
  for (let k = Math.max(0, lines.length - 60); k < lines.length; k++) keep.add(k)
  const out = [...keep].filter((k) => k < lines.length).sort((a, b) => a - b).map((k, n, all) => (n && all[n - 1] !== k - 1 ? '…\n' : '') + lines[k]!.slice(0, 500)).join('\n')
  return out.length > max ? `${out.slice(0, max / 2)}\n…\n${out.slice(-max / 2)}` : out
}
