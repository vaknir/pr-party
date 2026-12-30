import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { userInfo } from 'node:os'

export type Env = Record<string, string>
export class CommandError extends Error {
  readonly stderr: string
  readonly stdout: string
  readonly code: number | null
  constructor(command: string, code: number | null, stderr: string, stdout = '') {
    super(`${command} failed: ${stderr.trim().split('\n').slice(-3).join(' ').slice(0, 400) || `exit code ${code}`}`)
    this.stderr = stderr
    this.stdout = stdout
    this.code = code
  }
}
export type RunOptions = { cwd?: string; env: Env; input?: string; timeoutMs?: number; signal?: AbortSignal }

/** Never through a shell: arguments reach the program exactly as given. */
export function run(command: string, args: string[], o: RunOptions): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'], timeout: o.timeoutMs ?? 60_000, signal: o.signal })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d })
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr = (stderr + d).slice(-20_000) })
    child.on('error', (e) => reject((e as NodeJS.ErrnoException).code === 'ENOENT' ? new CommandError(command, null, `${command} was not found on this computer`) : e))
    child.on('close', (code) => (code === 0 ? resolve({ stdout, stderr }) : reject(new CommandError(command, code, stderr || stdout, stdout))))
    child.stdin.on('error', () => {})
    child.stdin.end(o.input ?? '')
  })
}

/**
 * The environment of the person's own terminal. Orca opened from the Dock has no shell variables,
 * and Orca withholds them from plugins anyway, so `gh`, an LLM gateway or AWS settings would be
 * missing. This asks the login shell once.
 */
export async function loginShellEnv(base: Env = process.env as Env): Promise<Env> {
  if (process.platform === 'win32') return base
  let shell = base.SHELL
  try { shell ||= userInfo().shell ?? '' } catch { /* no passwd entry */ }
  if (!shell || !/\/(zsh|bash|sh|fish)$/.test(shell)) return base
  const mark = '__pr_relay_env__'
  try {
    const { stdout } = await run(shell, ['-ilc', `printf '%s' ${mark}; command env -0; printf '%s' ${mark}`], { env: base, timeoutMs: 10_000 })
    const body = stdout.split(mark)[1]
    if (!body) return base
    const found: Env = {}
    for (const row of body.split('\0')) {
      const eq = row.indexOf('=')
      if (eq > 0) found[row.slice(0, eq)] = row.slice(eq + 1)
    }
    return { ...base, ...found, GIT_TERMINAL_PROMPT: '0' }
  } catch {
    return base
  }
}

/** The hosts `gh` is signed in to. Only their names are taken from its file. */
export async function ghHosts(env: Env): Promise<string[]> {
  const dir = env.GH_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(env.HOME ?? '', '.config'), 'gh')
  try { return [...(await readFile(join(dir, 'hosts.yml'), 'utf8')).matchAll(/^["']?([\w.-]+(?::\d+)?)["']?:\s*$/gm)].map((m) => m[1]!) } catch { return [] }
}
