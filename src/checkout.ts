// Separate copies of the repository, so an agent never touches the folder a person works in.
import { access, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CommandError, run, type Env } from './exec.ts'
import type { OpenPull } from './collide.ts'
import type { Pull } from './github.ts'

export type Checkout = { dir: string; headSha: string }
export interface Checkouts {
  open(pull: Pull, role: 'review' | 'fix'): Promise<Checkout>
  /** A file from the base branch, never from the pull request. */
  baseFile(pull: Pull, path: string): Promise<string | null>
  /** Commits what changed and pushes it to the pull request's branch. Null when nothing changed. */
  commitAndPush(pull: Pull, dir: string, message: string): Promise<string | null>
  /** Files that conflict when the newest commit is merged into its base; null when this Git cannot tell. */
  conflicts(pull: Pull): Promise<string[] | null>
  /** Fetches these pull requests into a copy that is already here, to compare them. Null when there is no copy: none is made for this. */
  survey(pull: Pull, all: OpenPull[]): Promise<{ git: (...args: string[]) => Promise<string>; at: Map<string, string> } | null>
  /** Merges the base into the checkout and leaves the conflicts in the files. Empty when there are none. */
  startMerge(pull: Pull, dir: string): Promise<string[]>
  /** Which of these files still have conflict marks in them. */
  unresolved(dir: string, files: string[]): Promise<string[]>
  /** What the pull request changes, from the local copy. */
  diff(pull: Pull, dir: string): Promise<string>
  runTests(dir: string, command: string): Promise<{ ok: boolean; output: string }>
}

const exists = (p: string) => access(p).then(() => true, () => false)

export class GitCheckouts implements Checkouts {
  private readonly root: string
  private readonly env: () => Promise<Env>
  private readonly findClone: (pull: Pull) => Promise<string | null>
  private readonly viaGh: () => Promise<boolean>
  private host = ''
  constructor(root: string, env: () => Promise<Env>, findClone: (pull: Pull) => Promise<string | null>, viaGh = async () => true) {
    this.root = root
    this.env = env
    this.findClone = findClone
    this.viaGh = viaGh
  }

  // Git hooks are off: a pull request can contain hook scripts, and a checkout would run them.
  private async git(cwd: string, ...args: string[]): Promise<string> {
    try {
      const { stdout } = await run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...this.credentials(), ...args], {
        cwd, env: await this.env(), timeoutMs: 180_000
      })
      return stdout.trim()
    } catch (e) {
      throw signInHelp(e, this.host) ?? e
    }
  }

  /** Over HTTPS, Git signs in as the account `gh` uses. With an MCP server, `gh` is left alone and Git uses its own login. */
  private credentials(): string[] {
    if (!this.host) return []
    const key = `credential.https://${this.host}.helper`
    return ['-c', `${key}=`, '-c', `${key}=!gh auth git-credential`]
  }

  /** The clone's own address for the repository, so SSH users keep using SSH. */
  private async remote(clone: string, pull: Pull): Promise<string> {
    const rows = (await this.git(clone, 'remote', '-v')).split('\n').map((l) => l.split(/\s+/)[1] ?? '')
    return rows.find((url) => remoteId(url) === remoteId(pull.cloneUrl)) ?? pull.cloneUrl
  }

  async survey(pull: Pull, all: OpenPull[]) {
    const dir = join(this.root, 'repos', pull.repo.replace('/', '__'))
    if (!(await this.findClone(pull)) && !(await exists(join(dir, 'HEAD')))) return null
    const clone = await this.clone(pull)
    const git = (...args: string[]) => this.git(clone, ...args)
    const bases = [...new Set(all.map((p) => p.baseRef))].filter((b) => /^[\w][\w./-]*$/.test(b))
    const remote = await this.remote(clone, pull)
    await git('fetch', '--no-tags', remote, ...bases.map((b) => `+refs/heads/${b}:refs/pr-relay/heads/${b}`), ...all.map((p) => `+refs/pull/${p.number}/head:refs/pr-relay/${p.number}`))
    return { git, at: new Map(await Promise.all(bases.map(async (b) => [b, await git('rev-parse', `refs/pr-relay/heads/${b}`)] as const))) }
  }
  private async clone(pull: Pull): Promise<string> {
    this.host = !(await this.viaGh()) ? '' : /^https:\/\/([\w.-]+(?::\d+)?)\//.exec(pull.cloneUrl)?.[1] ?? ''
    const known = await this.findClone(pull)
    if (known) return known
    const dir = join(this.root, 'repos', pull.repo.replace('/', '__'))
    if (!(await exists(join(dir, 'HEAD')))) {
      await mkdir(join(this.root, 'repos'), { recursive: true })
      await this.git(join(this.root, 'repos'), 'clone', '--bare', '--filter=blob:none', pull.cloneUrl, dir)
    }
    return dir
  }

  async open(pull: Pull, role: 'review' | 'fix'): Promise<Checkout> {
    const clone = await this.clone(pull)
    const dir = join(this.root, 'work', `${pull.repo.replace('/', '__')}-${pull.number}-${role}`)
    const remote = await this.remote(clone, pull)
    let headSha = ''
    // Right after a push GitHub can still serve the older commit; reviewing that would be wrong.
    for (let attempt = 0; ; attempt++) {
      await this.git(clone, 'fetch', '--no-tags', remote, `+refs/pull/${pull.number}/head:refs/pr-relay/${pull.number}`)
      headSha = await this.git(clone, 'rev-parse', `refs/pr-relay/${pull.number}`)
      if (headSha === pull.headSha || (await this.git(clone, 'merge-base', '--is-ancestor', pull.headSha, headSha).then(() => true, () => false))) break
      if (attempt === 4) throw new Error('GitHub does not serve the newest commit yet. Try again in a minute.')
      await new Promise((done) => setTimeout(done, 2000))
    }
    if (await exists(join(dir, '.git'))) {
      await this.git(dir, 'reset', '--hard', headSha)
      await this.git(dir, 'clean', '-fd')
    } else {
      await mkdir(join(this.root, 'work'), { recursive: true })
      await this.git(clone, 'worktree', 'prune')
      await this.git(clone, 'worktree', 'add', '--detach', dir, headSha)
    }
    return { dir, headSha }
  }

  private async fetchBase(clone: string, pull: Pull): Promise<string> {
    const ref = `refs/pr-relay/base-${pull.number}`
    await this.git(clone, 'fetch', '--no-tags', await this.remote(clone, pull), `+refs/heads/${pull.baseRef}:${ref}`)
    return ref
  }
  async conflicts(pull: Pull): Promise<string[] | null> {
    const clone = await this.clone(pull)
    const base = await this.fetchBase(clone, pull)
    await this.git(clone, 'fetch', '--no-tags', await this.remote(clone, pull), `+refs/pull/${pull.number}/head:refs/pr-relay/${pull.number}`)
    return trialMerge((...args) => this.git(clone, ...args), base, `refs/pr-relay/${pull.number}`)
  }
  async startMerge(pull: Pull, dir: string): Promise<string[]> {
    const base = await this.fetchBase(dir, pull)
    try { await this.git(dir, 'merge', '--no-commit', '--no-ff', '--no-verify', base) } catch (e) {
      const files = (await this.git(dir, 'diff', '--name-only', '--diff-filter=U', '-z')).split('\0').filter(Boolean)
      if (!files.length) throw e
      return files
    }
    return []
  }
  async unresolved(dir: string, files: string[]): Promise<string[]> {
    const left: string[] = []
    for (const f of files) {
      const text = await readFile(join(dir, f), 'utf8').catch(() => '') // deleted is an answer too
      if (/^(<{7}|>{7})( |$)/m.test(text)) left.push(f)
    }
    return left
  }

  async baseFile(pull: Pull, path: string): Promise<string | null> {
    const clone = await this.clone(pull)
    try {
      await this.git(clone, 'fetch', '--no-tags', await this.remote(clone, pull), `+refs/heads/${pull.baseRef}:refs/pr-relay/base-${pull.number}`)
      return await this.git(clone, 'show', `refs/pr-relay/base-${pull.number}:${path}`)
    } catch (e) {
      if (e instanceof CommandError && /does not exist|exists on disk, but not in/.test(e.stderr)) return null
      throw e
    }
  }

  async commitAndPush(pull: Pull, dir: string, message: string): Promise<string | null> {
    const shared = pull.defaultBranch || /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(await this.git(dir, 'ls-remote', '--symref', await this.remote(dir, pull), 'HEAD'))?.[1]
    if (!shared || pull.headRef === pull.baseRef || pull.headRef === shared) throw new Error('Refusing to push to a shared branch')
    await this.git(dir, 'add', '-A')
    if (!(await this.git(dir, 'status', '--porcelain'))) return null
    await this.git(dir, 'commit', '--no-verify', '-m', message)
    // No force: if somebody pushed meanwhile, this fails and a person hears about it.
    await this.git(dir, 'push', '--no-verify', await this.remote(dir, pull), `HEAD:refs/heads/${pull.headRef}`)
    return this.git(dir, 'rev-parse', 'HEAD')
  }

  async diff(pull: Pull, dir: string): Promise<string> {
    const base = `refs/pr-relay/base-${pull.number}`
    await this.git(dir, 'fetch', '--no-tags', await this.remote(dir, pull), `+refs/heads/${pull.baseRef}:${base}`)
    return this.git(dir, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', `${base}...HEAD`)
  }

  async runTests(dir: string, command: string): Promise<{ ok: boolean; output: string }> {
    // The person's own setting, run as they would type it.
    const shell = process.platform === 'win32' ? ['cmd', '/c'] : ['/bin/sh', '-c']
    try {
      const r = await run(shell[0]!, [shell[1]!, `(${command}) 2>&1`], { cwd: dir, env: { ...(await this.env()), CI: '1' }, timeoutMs: 15 * 60_000 })
      return { ok: true, output: r.stdout + r.stderr }
    } catch (e) {
      if (e instanceof CommandError) return { ok: false, output: e.stderr || e.message }
      throw e
    }
  }
}

/** Merges two commits without touching any folder. The files that conflict, or null when this Git is older than 2.38. */
export async function trialMerge(git: (...args: string[]) => Promise<string>, one: string, two: string): Promise<string[] | null> {
  try { await git('merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', one, two); return [] } catch (e) {
    // Exit code 1 means conflicts: the tree, then the files.
    if (e instanceof CommandError && e.code === 1) return [...new Set(e.stdout.split('\0').slice(1).filter(Boolean))]
    if (e instanceof CommandError && /usage|unknown option|not a valid object|not something we can merge/i.test(e.stderr)) return null
    throw e
  }
}

/** Everyone is expected to be signed in already. When Git is not, say so, with the one command that helps. */
export function signInHelp(e: unknown, host: string): Error | null {
  if (!(e instanceof CommandError)) return null
  const ssh = /([\w.-]+@[\w.-]+): Permission denied \(|Host key verification failed/.exec(e.stderr)
  if (ssh) return new Error(`Git could not sign in with your SSH key. See why with: ssh -T ${ssh[1] ?? `git@${host || 'your GitHub host'}`}`)
  if (/could not read (Username|Password)|Authentication failed|Invalid username or (password|token)/i.test(e.stderr)) {
    return new Error(host ? `Git is signed out of GitHub. Run this in a terminal: gh auth login --hostname ${host}` : 'Git is signed out of GitHub. Run `git pull` in your own copy of the repository and sign in there.')
  }
  return null
}

/** The clone Orca already has for this repository, recognised by its remote. */
export async function matchClone(paths: string[], pull: Pull, env: Env): Promise<string | null> {
  const want = remoteId(pull.cloneUrl)
  for (const dir of paths) {
    try {
      const { stdout } = await run('git', ['remote', '-v'], { cwd: dir, env, timeoutMs: 5000 })
      if (stdout.split('\n').some((l) => remoteId(l.split(/\s+/)[1] ?? '') === want)) return dir
    } catch { /* not a Git folder, or gone */ }
  }
  return null
}
export function remoteId(url: string): string {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+(?=\/))?[/:](.+?)(?:\.git)?\/?$/i.exec(url)
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : url
}
