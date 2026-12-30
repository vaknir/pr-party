// Which open pull requests get in each other's way. Everything here is measured with Git on this
// computer, without an agent: a trial merge of both, and the functions both change.
import { trialMerge } from './checkout.ts'

export type OpenPull = { repo: string; number: number; title: string; author: string; url: string; headSha: string; headRef: string; baseRef: string; draft: boolean }
export type Collision = {
  repo: string
  /** In the order to merge them. */
  first: OpenPull
  second: OpenPull
  why: string
  /** Files Git cannot merge by itself. Empty: it merges, but both change the same function. */
  conflicts: string[]
  functions: { file: string; name: string }[]
  /** The one that has to go first for both to merge cleanly; null when the order does not matter for that. */
  smooth: number | null
}
type Git = (...args: string[]) => Promise<string>
type Change = { files: Set<string>; functions: Map<string, Set<string>>; lines: number }

const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'do', 'try', 'with', 'function', 'await', 'new', 'throw', 'typeof', 'super', 'elif', 'match', 'when', 'guard', 'using', 'lock', 'foreach'])
const FILES = /\.(py|[cm]?[jt]sx?|go|rs|java|kt|kts|cs|swift|rb|php|scala|dart|c|cc|cpp|h|hpp|vue|svelte)$/i
const MODIFIERS = String.raw`(?:(?:export|default|pub(?:\([\w:]+\))?|public|private|protected|internal|static|async|abstract|override|final|open|suspend|unsafe|const|extern|virtual|sealed|data|readonly)\s+)*`
const CLASS = new RegExp(String.raw`^\s*${MODIFIERS}(?:class|interface|struct|enum|trait|impl(?:<[^>]*>)?|module|namespace|object|extension)\s+([\w.$]+)`)
const FUNCTIONS = [
  new RegExp(String.raw`^\s*${MODIFIERS}(?:def|func|fun|fn|function\*?)\s+(?:\([^)]*\)\s*)?(?:self\.)?([\w$]+)`),
  // const name = (a) => …, name: function () …
  /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>)/,
  // A method: name(…) {   Type name(…) {
  new RegExp(String.raw`^\s*${MODIFIERS}(?:[\w<>[\],.?*&]+\s+)?([\w$#]+)\s*(?:<[^>]*>)?\([^;]*(?:\{|,|\()\s*$`)
]
function definition(line: string): { name: string; isClass: boolean } | null {
  const c = CLASS.exec(line)
  if (c) return { name: c[1]!, isClass: true }
  for (const f of FUNCTIONS) { const m = f.exec(line); if (m && !KEYWORDS.has(m[1]!) && !/^\s*(?:return|await|else|new|throw)\b/.test(line)) return { name: m[1]!, isClass: false } }
  return null
}
const indent = (l: string) => /^[ \t]*/.exec(l)![0].replace(/\t/g, '    ').length

/** The function a line belongs to, from indentation: the outermost one, with its class. Null outside of any. */
export function functionAt(lines: string[], n: number): string | null {
  const text = lines[n]
  if (!text || !/\w/.test(text)) return null
  const chain: { name: string; isClass: boolean }[] = []
  const own = definition(text)
  if (own) chain.push(own)
  let depth = indent(text)
  for (let k = n - 1; k >= 0 && depth > 0; k--) {
    const l = lines[k]!
    if (!/\w/.test(l) || indent(l) >= depth) continue
    const d = definition(l)
    if (d) chain.unshift(d)
    depth = indent(l)
  }
  const at = chain.findIndex((d) => !d.isClass)
  return at < 0 ? null : chain.slice(0, at + 1).map((d) => d.name).join('.')
}

async function changeOf(git: Git, base: string, head: string): Promise<Change> {
  const from = await git('merge-base', base, head)
  const diff = await git('diff', '-U0', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', from, head)
  const files = new Set<string>()
  const functions = new Map<string, Set<string>>()
  let lines = 0
  const hunks: { file: string; old: [number, number]; now: [number, number] }[] = []
  let file = ''
  let skip = 0
  for (const row of diff.split('\n')) {
    if (skip > 0) { if (!row.startsWith('\\')) skip--; continue }
    const head = /^diff --git a\/(.+) b\/\1$/.exec(row)
    if (head) { file = head[1]!; files.add(file) }
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row)
    if (!h) continue
    const old: [number, number] = [Number(h[1]), Number(h[2] ?? 1)]
    const now: [number, number] = [Number(h[3]), Number(h[4] ?? 1)]
    skip = old[1] + now[1]
    lines += skip
    if (FILES.test(file)) hunks.push({ file, old, now })
  }
  const text = new Map<string, string[]>()
  const read = async (sha: string, path: string) => {
    const key = `${sha}:${path}`
    if (!text.has(key)) text.set(key, (await git('show', key).catch(() => '')).split('\n'))
    return text.get(key)!
  }
  for (const h of hunks.slice(0, 2000)) for (const [sha, [start, length]] of [[head, h.now], [from, h.old]] as const) {
    if (!length) continue
    const all = await read(sha, h.file)
    for (let n = start - 1; n < start - 1 + length; n++) {
      const name = functionAt(all, n)
      if (name) (functions.get(h.file) ?? functions.set(h.file, new Set()).get(h.file)!).add(name)
    }
  }
  return { files, functions, lines }
}

/** Remembers what a commit changes, so only new commits cost anything. */
export class Collider {
  private repos = new Map<string, Collider>()
  of(repo: string): Collider { return this.repos.get(repo) ?? this.repos.set(repo, new Collider()).get(repo)! }
  private changes = new Map<string, Promise<Change>>()
  private pairs = new Map<string, Promise<Pick<Collision, 'conflicts' | 'functions' | 'smooth'> | null>>()

  /** Pairs with at least one of `mine`. `at` gives each base branch's commit. */
  async find(git: Git, pulls: OpenPull[], mine: (p: OpenPull) => boolean, at: Map<string, string>, isReady: (p: OpenPull) => boolean): Promise<Collision[]> {
    const found: Collision[] = []
    const changes = new Map<OpenPull, Change>()
    const used = new Set<string>()
    for (const p of pulls) {
      const base = at.get(p.baseRef)
      if (!base) continue
      const key = `${base} ${p.headSha}`
      used.add(key)
      if (!this.changes.has(key)) this.changes.set(key, changeOf(git, base, p.headSha))
      const c = await this.changes.get(key)!.catch(() => { this.changes.delete(key); return null })
      if (c) changes.set(p, c)
    }
    for (const [n, a] of pulls.entries()) for (const b of pulls.slice(n + 1)) {
      const [ca, cb] = [changes.get(a), changes.get(b)]
      if (!ca || !cb || a.baseRef !== b.baseRef || a.headSha === b.headSha || !(mine(a) || mine(b))) continue
      if (![...ca.files].some((f) => cb.files.has(f))) continue
      const base = at.get(a.baseRef)!
      const key = `${base} ${a.headSha} ${b.headSha}`
      used.add(key)
      if (!this.pairs.has(key)) this.pairs.set(key, this.compare(git, base, a, b, ca, cb))
      const hit = await this.pairs.get(key)!.catch(() => { this.pairs.delete(key); return null })
      if (hit && (hit.conflicts.length || hit.functions.length)) found.push({ repo: a.repo, ...order(a, b, ca.lines, cb.lines, isReady, hit.smooth), ...hit })
    }
    for (const m of [this.changes, this.pairs]) for (const k of m.keys()) if (!used.has(k)) m.delete(k)
    return found.sort((x, y) => Number(y.conflicts.length > 0) - Number(x.conflicts.length > 0))
  }

  private async compare(git: Git, base: string, a: OpenPull, b: OpenPull, ca: Change, cb: Change) {
    const contains = (x: string, y: string) => git('merge-base', '--is-ancestor', x, y).then(() => true, () => false)
    // One is built on the other: that is an order already, not a collision.
    if ((await contains(a.headSha, b.headSha)) || (await contains(b.headSha, a.headSha))) return null
    const functions: Collision['functions'] = []
    for (const [file, names] of ca.functions) for (const name of names) if (cb.functions.get(file)?.has(name)) functions.push({ file, name })
    // As it will happen: one is merged into the base, then the other.
    const [soloA, soloB] = [await trialMerge(git, base, a.headSha), await trialMerge(git, base, b.headSha)]
    if (soloA === null || soloB === null) return { conflicts: [], functions, smooth: null }
    // Both ways round: the order alone can decide whether they conflict.
    const after = async (first: OpenPull, solo: string[], second: OpenPull): Promise<string[]> => {
      let one = first.headSha
      if (!solo.length) {
        const tree = (await git('merge-tree', '--write-tree', '--no-messages', base, first.headSha)).split('\n')[0]!
        one = await git('-c', 'user.name=PR Party', '-c', 'user.email=pr-party@example.invalid', 'commit-tree', tree, '-p', base, '-p', first.headSha, '-m', 'Trial merge')
      }
      // What already conflicts with the base alone is shown there, not blamed on the other one.
      return ((await trialMerge(git, one, second.headSha)) ?? []).filter((f) => !soloA.includes(f) && !soloB.includes(f))
    }
    const [ab, ba] = [await after(a, soloA, b), await after(b, soloB, a)]
    const smooth = ab.length && !ba.length ? b : ba.length && !ab.length ? a : null
    return { conflicts: ab.length ? ab : ba, functions, smooth: smooth?.number ?? null }
  }
}

function order(a: OpenPull, b: OpenPull, la: number, lb: number, isReady: (p: OpenPull) => boolean, smooth: number | null): Pick<Collision, 'first' | 'second' | 'why'> {
  const go = (first: OpenPull, why: string) => ({ first, second: first === a ? b : a, why })
  if (smooth !== null) return go(a.number === smooth ? a : b, 'In this order both merge cleanly.')
  const [ra, rb] = [isReady(a), isReady(b)]
  if (ra !== rb) return go(ra ? a : b, 'It is ready.')
  if (a.draft !== b.draft) return go(a.draft ? b : a, 'The other one is a draft.')
  if (la !== lb && Math.max(la, lb) >= 2 * Math.min(la, lb)) return go(la > lb ? a : b, 'It is the bigger change, so the other one is easier to adapt.')
  return go(a.number < b.number ? a : b, 'It is the older one.')
}
