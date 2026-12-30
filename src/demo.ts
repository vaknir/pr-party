// A pretend GitHub on this computer: a real Git repository and a JSON file. It lets one person try
// a whole round alone, and lets the tests run one without a network.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { run, type Env } from './exec.ts'
import type { Check, Checks } from './ready.ts'
import { trialMerge } from './checkout.ts'
import type { GitHub, LineComment, Pull, PullRef, RelayComment } from './github.ts'
import { sameLogin } from './state.ts'

type FakePull = {
  number: number; title: string; body: string; author: string; branch: string; requested: string[]; updated: number
  comments: (RelayComment & { editor: string })[]
  reviews: { by: string; sha: string; body: string; comments: LineComment[] }[]
}
type Data = { seq: number; pulls: FakePull[] }

export class LocalGitHub {
  readonly origin: string
  readonly repo: string
  private readonly dir: string
  private readonly env: Env
  data: Data = { seq: 0, pulls: [] }
  /** The pretend checks. None, unless somebody sets them. */
  ci: (sha: string) => Checks | Promise<Checks> = () => ({ list: [], awaited: [], partial: false })
  logs = new Map<string, string>()
  constructor(dir: string, env: Env, repo = 'demo/coffee-shop') {
    this.dir = dir
    this.env = env
    this.repo = repo
    this.origin = join(dir, `${repo.replace('/', '__')}.git`)
  }
  private git(cwd: string, ...args: string[]): Promise<string> {
    const id = ['-c', 'user.name=PR Party demo', '-c', 'user.email=demo@example.invalid', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false']
    return run('git', [...id, ...args], { cwd, env: this.env }).then((r) => r.stdout.trim())
  }

  /** Starts over with one repository and the pull request described by the two file sets. */
  async create(input: { base: Record<string, string>; change: Record<string, string>; branch: string; title: string; body: string; author: string }): Promise<PullRef> {
    await rm(this.dir, { recursive: true, force: true })
    const seed = join(this.dir, 'seed')
    await mkdir(seed, { recursive: true })
    const write = async (files: Record<string, string>) => {
      for (const [path, text] of Object.entries(files)) {
        await mkdir(join(seed, path, '..'), { recursive: true })
        await writeFile(join(seed, path), text)
      }
      await this.git(seed, 'add', '-A')
    }
    await this.git(seed, 'init', '-q', '-b', 'main')
    await write(input.base)
    await this.git(seed, 'commit', '-qm', 'Start')
    await this.git(seed, 'checkout', '-qb', input.branch)
    await write(input.change)
    await this.git(seed, 'commit', '-qm', input.title)
    await this.git(this.dir, 'clone', '-q', '--bare', seed, this.origin)
    await this.git(this.origin, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    this.data = { seq: 1, pulls: [{ number: 1, title: input.title, body: input.body, author: input.author, branch: input.branch, requested: [], updated: 1, comments: [], reviews: [] }] }
    await this.syncRefs()
    await this.save()
    return { repo: this.repo, number: 1 }
  }
  /** Somebody else's commit on another branch, which is made when it is not there. */
  async pushTo(branch: string, files: Record<string, string>, from = 'main'): Promise<void> {
    const dir = join(this.dir, `push-${branch}`)
    const known = await this.git(this.origin, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`).then(() => true, () => false)
    await this.git(this.origin, 'worktree', 'add', '--detach', dir, `refs/heads/${known ? branch : from}`)
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(dir, path, '..'), { recursive: true })
      await writeFile(join(dir, path), text)
    }
    await this.git(dir, 'add', '-A')
    await this.git(dir, 'commit', '-qm', `Change ${branch}`)
    await this.git(this.origin, 'update-ref', `refs/heads/${branch}`, await this.git(dir, 'rev-parse', 'HEAD'))
    await this.git(this.origin, 'worktree', 'remove', '--force', dir)
  }
  /** One more pull request, from its own branch. */
  async add(input: { title: string; author: string; branch: string; change: Record<string, string>; from?: string }): Promise<PullRef> {
    await this.pushTo(input.branch, input.change, input.from)
    const number = this.data.pulls.length + 1
    this.data.pulls.push({ number, title: input.title, body: '', author: input.author, branch: input.branch, requested: [], updated: ++this.data.seq, comments: [], reviews: [] })
    await this.syncRefs()
    await this.save()
    return { repo: this.repo, number }
  }
  async open(): Promise<boolean> {
    try { this.data = JSON.parse(await readFile(join(this.dir, 'github.json'), 'utf8')); return true } catch { return false }
  }
  private save(): Promise<void> { return writeFile(join(this.dir, 'github.json'), JSON.stringify(this.data, null, 1)) }
  /** GitHub offers every pull request as refs/pull/N/head. */
  private async syncRefs(): Promise<void> {
    for (const p of this.data.pulls) await this.git(this.origin, 'update-ref', `refs/pull/${p.number}/head`, `refs/heads/${p.branch}`)
  }
  find(ref: PullRef): FakePull {
    const p = this.data.pulls.find((x) => x.number === ref.number)
    if (!p || ref.repo !== this.repo) throw new Error('Not Found')
    return p
  }
  async change(ref: PullRef, edit: (p: FakePull) => void): Promise<void> {
    const p = this.find(ref)
    edit(p)
    p.updated = ++this.data.seq
    await this.save()
  }

  /** One real check for the trial: the project's own tests, run on this computer for every commit. */
  runTests(): void {
    const seen = new Map<string, Check['state']>()
    this.ci = (sha) => {
      if (!seen.has(sha)) {
        seen.set(sha, 'running')
        void (async () => {
          const dir = join(this.dir, `ci-${sha.slice(0, 8)}`)
          await rm(dir, { recursive: true, force: true })
          await this.git(this.origin, 'worktree', 'prune')
          await this.git(this.origin, 'worktree', 'add', '--detach', dir, sha)
          const wait = new Promise((r) => setTimeout(r, 2500)) // long enough to be seen
          const out = await run('npm', ['test'], { cwd: dir, env: { ...this.env, CI: '1' } }).then((r) => ({ ok: true, text: r.stdout }), (e) => ({ ok: false, text: `${e.stdout ?? ''}${e.stderr ?? e}` }))
          await wait
          this.logs.set('tests', out.text)
          seen.set(sha, out.ok ? 'passed' : 'failed')
          await rm(dir, { recursive: true, force: true })
        })().catch((e) => { this.logs.set('tests', String(e)); seen.set(sha, 'failed') })
      }
      return { list: [{ name: 'tests', state: seen.get(sha)!, id: 1, url: null, required: true }], awaited: [], partial: false }
    }
  }

  as(login: string): GitHub {
    const stamp = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString()
    const pull = async (ref: PullRef): Promise<Pull> => {
      await this.syncRefs()
      const p = this.find(ref)
      return {
        repo: this.repo, number: p.number, title: p.title, body: p.body, url: `https://github.com/${this.repo}/pull/${p.number}`,
        author: p.author, state: 'open', headSha: await this.git(this.origin, 'rev-parse', `refs/heads/${p.branch}`),
        headRef: p.branch, headRepo: this.repo, baseRef: 'main', defaultBranch: 'main', cloneUrl: this.origin,
        updatedAt: stamp(p.updated), requested: [...p.requested],
        mergeable: (await trialMerge((...a) => this.git(this.origin, ...a), 'refs/heads/main', `refs/heads/${p.branch}`))?.length === 0
      }
    }
    return {
      me: async () => login,
      involvingMe: async () => this.data.pulls
        .filter((p) => sameLogin(p.author, login) || p.requested.some((r) => sameLogin(r, login)))
        .map((p) => ({ repo: this.repo, number: p.number, title: p.title, author: p.author, updatedAt: stamp(p.updated), url: `https://github.com/${this.repo}/pull/${p.number}`, mine: sameLogin(p.author, login) })),
      host: async () => 'github.com',
      gaps: async () => [],
      pull,
      diff: async (ref) => { await this.syncRefs(); return run('git', ['diff', `main...${this.find(ref).branch}`], { cwd: this.origin, env: this.env }).then((r) => r.stdout) },
      relayComments: async (ref) => this.find(ref).comments.map(({ id, body, author }) => ({ id, body, author })),
      lastEditor: async (ref, id) => this.find(ref).comments.find((c) => c.id === id)?.editor ?? null,
      createComment: async (ref, body) => {
        const id = this.data.seq + 1000
        await this.change(ref, (p) => p.comments.push({ id, body, author: login, editor: login }))
        return id
      },
      updateComment: (ref, id, body) => this.change(ref, (p) => {
        const c = p.comments.find((x) => x.id === id)
        if (!c) throw new Error('Not Found')
        Object.assign(c, { body, editor: login })
      }),
      review: (ref, r) => this.change(ref, (p) => {
        p.reviews.push({ by: login, ...r })
        p.requested = p.requested.filter((x) => !sameLogin(x, login))
      }),
      people: async () => [],
      editsComments: async () => true,
      openPulls: async () => Promise.all(this.data.pulls.map(async (x) => { const p = await pull({ repo: this.repo, number: x.number }); return { ...p, draft: false } })),
      checks: async (p, sha = p.headSha) => this.ci(sha),
      checkLog: async (_p, check) => this.logs.get(check.name) ?? '',
      cancelRequest: (ref, who) => this.change(ref, (p) => { p.requested = p.requested.filter((x) => !sameLogin(x, who)) }),
      requestReview: (ref, who) => this.change(ref, (p) => { p.requested = [...new Set([...p.requested, who])] })
    }
  }
}

/** Somebody else's change to the same lines, to show how a collision looks. */
export const DEMO_OTHER = {
  branch: 'customer-currency', title: 'Charge in the customer\u2019s currency',
  change: { 'src/pay.js': "import { charge as send } from './provider.js'\n\nexport async function pay(order, charge = send) {\n  return charge({ ...order, currency: order.customer.currency })\n}\n" }
}

/** A small change with a real bug in it: a retry that can charge a customer twice. */
export const DEMO = {
  branch: 'retry-payments',
  title: 'Retry failed card payments',
  body: 'The card provider times out sometimes. This tries again up to three times.',
  base: {
    'package.json': '{ "name": "coffee-shop", "type": "module", "scripts": { "test": "node --test" } }\n',
    'src/provider.js': `// Talks to the card provider. A timeout does not say whether the card was charged.
export async function charge(order, { idempotencyKey } = {}) {
  const response = await fetch('https://cards.example.invalid/charge', {
    method: 'POST',
    headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
    body: JSON.stringify({ order: order.id, amount: order.total })
  })
  if (!response.ok) throw new Error('charge failed: ' + response.status)
  return response.json()
}
`,
    'src/pay.js': `import { charge as send } from './provider.js'

export async function pay(order, charge = send) {
  return charge(order)
}
`
  } as Record<string, string>,
  change: {
    'src/pay.js': `import { charge as send } from './provider.js'

const ATTEMPTS = 3

export async function pay(order, charge = send) {
  let lastError
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      return await charge(order)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError
}
`,
    'test/pay.test.js': `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pay } from '../src/pay.js'

test('tries again after a failure', async () => {
  let calls = 0
  const result = await pay({ id: 'o1', total: 450 }, async () => {
    if (++calls < 2) throw new Error('timeout')
    return { ok: true }
  })
  assert.deepEqual(result, { ok: true })
  assert.equal(calls, 2)
})
`
  } as Record<string, string>
}
