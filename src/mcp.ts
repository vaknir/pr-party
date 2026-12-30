// A small MCP client: enough to list a server's tools and call them. The servers come from the
// person's own Claude Code settings. Those entries can hold secrets, so only names leave this file.
import { spawn, type ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as tls from 'node:tls'
import type { Env } from './exec.ts'

export type ServerConfig = { type?: string; command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> }
export type Server = { name: string; from: 'company' | 'you'; config: ServerConfig }
export type Schema = { type?: string | string[]; enum?: unknown[]; anyOf?: Schema[]; default?: unknown; const?: unknown }
export type Tool = { name: string; description?: string; inputSchema?: { properties?: Record<string, Schema>; required?: string[] } }
export type ToolResult = { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean }

const PROTOCOL = '2025-06-18'
const TIMEOUT_MS = 40_000
const COMPANY_FILE: Partial<Record<NodeJS.Platform, string>> = {
  darwin: '/Library/Application Support/ClaudeCode/managed-mcp.json',
  linux: '/etc/claude-code/managed-mcp.json',
  win32: 'C:\\Program Files\\ClaudeCode\\managed-mcp.json'
}

/** Servers from the company's file and the person's own. A repository's `.mcp.json` is somebody else's text: not read. */
export async function listServers(env: Env, companyFile = COMPANY_FILE[process.platform]): Promise<Server[]> {
  const read = async (path: string) => { try { return JSON.parse(await readFile(path, 'utf8')) } catch { return {} } }
  const found = new Map<string, Server>()
  const add = (from: Server['from'], servers: unknown) => {
    for (const [name, config] of Object.entries((servers ?? {}) as Record<string, ServerConfig>)) {
      if (config && typeof config === 'object' && (config.command || config.url) && !found.has(name)) found.set(name, { name, from, config })
    }
  }
  if (companyFile) add('company', (await read(companyFile)).mcpServers)
  const own = await read(join(env.CLAUDE_CONFIG_DIR || env.HOME || homedir(), '.claude.json'))
  add('you', own.mcpServers)
  for (const project of Object.values((own.projects ?? {}) as Record<string, { mcpServers?: unknown }>)) add('you', project?.mcpServers)
  return [...found.values()]
}

/** `${NAME}` and `${NAME:-default}`, as Claude Code writes them. */
export function expand(text: string, env: Env): string {
  return text.replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (_all, name: string, other?: string) => {
    const value = env[name] || other
    if (value === undefined) throw new Error(`The MCP server's settings use ${name}, which is not set in your shell.`)
    return value
  })
}

export class SignInNeeded extends Error {}

type Reply = { id?: number | string; method?: string; result?: any; error?: { code?: number; message?: string } }
interface Wire { send(message: object, id?: number): Promise<Reply | null>; close(): void }

export class McpClient {
  private wire: Wire | null = null
  private ready: Promise<void> | null = null
  private seq = 0
  private readonly server: Server
  private readonly env: Env
  constructor(server: Server, env: Env) { this.server = server; this.env = env }

  private open(): Promise<void> {
    return (this.ready ??= (async () => {
      const { config, name } = this.server
      if (config.type === 'sse') throw new Error(`"${name}" uses the older SSE connection, which PR Party does not support.`)
      this.wire = config.url ? new WebWire(config, this.env, name) : new CommandWire(config, this.env, name, () => { this.ready = null })
      await this.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'pr-party', version: '0.9.0' } })
      await this.wire.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    })().catch((e) => { this.close(); throw e }))
  }
  private async request(method: string, params: object): Promise<any> {
    const id = ++this.seq
    const reply = await this.wire!.send({ jsonrpc: '2.0', id, method, params }, id)
    if (!reply) throw new Error(`"${this.server.name}" did not answer.`)
    if (reply.error) throw new Error(`"${this.server.name}": ${String(reply.error.message ?? 'error').slice(0, 300)}`)
    return reply.result
  }
  async tools(): Promise<Tool[]> {
    await this.open()
    const all: Tool[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page++) {
      const r = await this.request('tools/list', cursor ? { cursor } : {})
      all.push(...(r?.tools ?? []))
      if (!(cursor = r?.nextCursor)) break
    }
    return all
  }
  async call(name: string, args: object): Promise<ToolResult> {
    await this.open()
    const result = (await this.request('tools/call', { name, arguments: args })) as ToolResult
    if (result?.isError) throw new Error(`${name}: ${texts(result).join(' ').slice(0, 300) || 'failed'}`)
    return result ?? {}
  }
  close(): void { this.wire?.close(); this.wire = null; this.ready = null }
}
export const texts = (r: ToolResult): string[] => (r.content ?? []).filter((c) => c.type === 'text' && typeof c.text === 'string').map((c) => c.text!)

class CommandWire implements Wire {
  private readonly child: ChildProcess
  private readonly waiting = new Map<number, { resolve(r: Reply): void; reject(e: Error): void }>()
  constructor(config: ServerConfig, env: Env, name: string, onExit: () => void) {
    const own = Object.fromEntries(Object.entries(config.env ?? {}).map(([k, v]) => [k, expand(String(v), env)]))
    this.child = spawn(expand(config.command!, env), (config.args ?? []).map((a) => expand(String(a), env)), { env: { ...env, ...own }, stdio: ['pipe', 'pipe', 'ignore'] })
    const end = (e: Error) => { onExit(); for (const w of this.waiting.values()) w.reject(e); this.waiting.clear() }
    this.child.on('error', () => end(new Error(`"${name}" could not be started.`)))
    this.child.on('close', () => end(new Error(`"${name}" stopped.`)))
    this.child.stdin!.on('error', () => {})
    let rest = ''
    this.child.stdout!.setEncoding('utf8').on('data', (d: string) => {
      const lines = (rest + d).split('\n')
      rest = lines.pop()!
      for (const line of lines) {
        let m: Reply
        try { m = JSON.parse(line) } catch { continue }
        if (m.method && m.id !== undefined) {
          this.write({ jsonrpc: '2.0', id: m.id, ...(m.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Not supported' } }) })
        } else if (typeof m.id === 'number') { this.waiting.get(m.id)?.resolve(m); this.waiting.delete(m.id) }
      }
    })
  }
  private write(message: object): void { this.child.stdin!.write(`${JSON.stringify(message)}\n`) }
  send(message: object, id?: number): Promise<Reply | null> {
    if (id === undefined) { this.write(message); return Promise.resolve(null) }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error('The MCP server took too long to answer.')) }, TIMEOUT_MS)
      const over = <T>(then: (v: T) => void) => (v: T) => { clearTimeout(timer); then(v) }
      this.waiting.set(id, { resolve: over(resolve), reject: over(reject) })
      this.write(message)
    })
  }
  close(): void { this.child.kill() }
}

class WebWire implements Wire {
  private session: string | null = null
  private ca: Promise<string[] | undefined> | null = null
  private readonly url: URL
  private readonly headers: Record<string, string>
  private readonly env: Env
  private readonly name: string
  constructor(config: ServerConfig, env: Env, name: string) {
    this.url = new URL(expand(config.url!, env))
    this.headers = Object.fromEntries(Object.entries(config.headers ?? {}).map(([k, v]) => [k, expand(String(v), env)]))
    this.env = env
    this.name = name
  }
  /** Company servers often use the company's own certificate, given to Claude Code in this variable. */
  private authorities(): Promise<string[] | undefined> {
    return (this.ca ??= (async () => {
      const system = (tls as { getCACertificates?: (t: string) => string[] }).getCACertificates?.('system') ?? []
      const extra = this.env.NODE_EXTRA_CA_CERTS ? [await readFile(this.env.NODE_EXTRA_CA_CERTS, 'utf8')] : []
      return system.length || extra.length ? [...tls.rootCertificates, ...system, ...extra] : undefined
    })())
  }
  async send(message: object, id?: number): Promise<Reply | null> {
    const secure = this.url.protocol === 'https:'
    const ca = secure ? await this.authorities() : undefined
    const headers: Record<string, string> = { ...this.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
    if (this.session) headers['Mcp-Session-Id'] = this.session
    if (id !== 1) headers['MCP-Protocol-Version'] = PROTOCOL
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { req.destroy(); reject(new Error(`"${this.name}" took too long to answer.`)) }, TIMEOUT_MS)
      const finish = (r: Reply | null) => { clearTimeout(timer); resolve(r); req.destroy() }
      const fail = (e: Error) => { clearTimeout(timer); reject(e); req.destroy() }
      // Redirects are not followed, so the configured headers only ever go to the configured address.
      const req = (secure ? httpsRequest : httpRequest)(this.url, { method: 'POST', headers, ca }, (res) => {
        const code = res.statusCode ?? 0
        const session = res.headers['mcp-session-id']
        if (typeof session === 'string') this.session = session
        if (code === 401 || code === 403) return fail(new SignInNeeded(`"${this.name}" asks for its own sign-in (HTTP ${code}).`))
        if (code < 200 || code > 299) return fail(new Error(`"${this.name}" answered with HTTP ${code}.`))
        if (id === undefined) { res.resume(); return finish(null) }
        const stream = String(res.headers['content-type']).includes('text/event-stream')
        let text = ''
        const take = (json: string) => {
          let m: Reply | Reply[]
          try { m = JSON.parse(json) } catch { return }
          const mine = [m].flat().find((r) => r?.id === id && !r.method)
          if (mine) finish(mine)
        }
        res.setEncoding('utf8').on('data', (d: string) => {
          text += d
          if (!stream) return
          const events = text.split(/\r?\n\r?\n/)
          text = events.pop()!
          for (const e of events) take(e.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n'))
        })
        res.on('end', () => { if (!stream) take(text); finish(null) })
      })
      req.on('error', (e) => fail(new Error(`"${this.name}" could not be reached: ${e.message}`)))
      req.end(JSON.stringify(message))
    })
  }
  close(): void {}
}
