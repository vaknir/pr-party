// One `claude -p` run: started with only the tools its job needs, followed live, steerable.
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { isAbsolute, relative } from 'node:path'
import type { Env } from './exec.ts'

export type Job = 'review' | 'fix'
export type Activity = { at: number; kind: 'read' | 'search' | 'edit' | 'say' | 'you' | 'step'; text: string }
export type RunRequest = {
  job: Job
  cwd: string
  prompt: string
  schema: object
  model: string
  env: Env
  resume?: string
  timeoutMs?: number
}
export type RunOutcome = { sessionId: string | null; output: unknown; filesRead: string[] }
export type Running = {
  done: Promise<RunOutcome>
  /** Adds an instruction; the agent takes it as its next step in the same session. */
  steer(text: string): boolean
  stop(): void
}
export type RunHooks = { onActivity(a: Activity): void; onSession(id: string): void }
export type Agent = (request: RunRequest, hooks: RunHooks) => Running

export class AgentError extends Error {
  readonly kind: 'login' | 'stopped' | 'failed'
  constructor(kind: 'login' | 'stopped' | 'failed', message: string) {
    super(message)
    this.kind = kind
  }
}

const TOOLS: Record<Job, string> = { review: 'Read,Grep,Glob', fix: 'Read,Grep,Glob,Edit,Write' }

export function claudeArgs(r: Pick<RunRequest, 'job' | 'schema' | 'model' | 'resume'>): string[] {
  return [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    // Only these tools exist for the run: no shell, no web, no MCP servers.
    '--tools', TOOLS[r.job],
    '--strict-mcp-config',
    // Outside the checkout, reads and writes are refused instead of asked about.
    '--permission-mode', r.job === 'review' ? 'dontAsk' : 'acceptEdits',
    // The person's own settings (gateway, model) apply; settings files inside the pull request do not.
    '--setting-sources', 'user',
    '--json-schema', JSON.stringify(r.schema),
    ...(r.model ? ['--model', r.model] : []),
    ...(r.resume ? ['--resume', r.resume] : [])
  ]
}

const LOGIN_TROUBLE = /not (?:logged|signed) in|please run \/login|authentication|invalid api key|oauth|expired.{0,20}(?:token|session|credential)|(?:token|session|credential).{0,20}expired|\b401\b/i
const clip = (s: string, n = 200) => { const f = s.replace(/\s+/g, ' ').trim(); return f.length > n ? `${f.slice(0, n - 1)}…` : f }

export const claudeAgent: Agent = (request, hooks) => {
  const child = spawn('claude', claudeArgs(request), { cwd: request.cwd, env: request.env, stdio: ['pipe', 'pipe', 'pipe'] })
  const local = (p: unknown) => {
    const path = String(p ?? '')
    const rel = isAbsolute(path) ? relative(request.cwd, path) : path
    return rel.startsWith('..') ? path : rel || 'the whole project'
  }
  const filesRead = new Set<string>()
  const waiting: string[] = []
  let sessionId: string | null = null
  let output: unknown
  let failure: string | null = null
  let finished = false
  let stopped = false
  let timedOut = false
  let stderr = ''
  let stop: () => void = () => {}
  const send = (text: string) => child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`)
  const say = (kind: Activity['kind'], text: string) => hooks.onActivity({ at: Date.now(), kind, text: clip(text) })

  const onEvent = (e: any) => {
    if (typeof e.session_id === 'string' && e.session_id !== sessionId) hooks.onSession((sessionId = e.session_id as string))
    if (e.type === 'assistant') {
      for (const part of e.message?.content ?? []) {
        if (part.type === 'text' && part.text?.trim()) say('say', part.text)
        if (part.type !== 'tool_use') continue
        const i = part.input ?? {}
        if (part.name === 'Read') { filesRead.add(local(i.file_path)); say('read', local(i.file_path)) }
        else if (part.name === 'Grep') say('search', `“${i.pattern ?? ''}”${i.path ? ` in ${local(i.path)}` : ''}`)
        else if (part.name === 'Glob') say('search', String(i.pattern ?? ''))
        else if (part.name === 'Edit' || part.name === 'Write') say('edit', local(i.file_path))
      }
    }
    if (e.type === 'result') {
      failure = e.is_error || e.subtype !== 'success' ? String(e.result || e.errors?.join(' ') || e.subtype || 'The run failed') : null
      if (!failure) output = e.structured_output ?? output
      const next = failure ? undefined : waiting.shift()
      if (next !== undefined) send(next)
      else { finished = true; child.stdin.end() }
    }
  }

  const done = new Promise<RunOutcome>((resolve, reject) => {
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM') }, request.timeoutMs ?? 30 * 60_000)
    let force: NodeJS.Timeout | undefined
    let buffer = ''
    const decoder = new StringDecoder('utf8')
    child.stdout.on('data', (chunk) => {
      buffer += decoder.write(chunk)
      for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        let event: unknown
        try { event = JSON.parse(line) } catch { continue }
        onEvent(event)
      }
    })
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000) })
    child.stdin.on('error', () => {})
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(new AgentError('failed', (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'Claude Code (`claude`) was not found on this computer' : e.message))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      clearTimeout(force)
      const trouble = failure ?? (code === 0 && output !== undefined ? null : stderr.trim() || `Claude Code ended with code ${code}`)
      if (stopped) reject(new AgentError('stopped', 'Stopped'))
      else if (timedOut) reject(new AgentError('failed', 'The agent ran for too long and was stopped'))
      else if (trouble) reject(new AgentError(LOGIN_TROUBLE.test(trouble) ? 'login' : 'failed', clip(trouble, 300)))
      else resolve({ sessionId, output, filesRead: [...filesRead] })
    })
    child.once('exit', () => clearTimeout(force))
    stop = () => {
      stopped = true
      child.kill('SIGTERM')
      force = setTimeout(() => child.kill('SIGKILL'), 5000)
    }
  })
  send(request.prompt)
  return {
    done,
    steer(text) {
      if (finished || stopped) return false
      waiting.push(`One more thing to include, from the person you work for: ${text}\nThen give your complete result again, covering everything so far.`)
      say('you', text)
      return true
    },
    stop: () => stop()
  }
}
