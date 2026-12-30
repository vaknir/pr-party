// Orca glue: timers, settings, notifications, the status bar, and what the panel can ask for.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import type { OrcaWorkerApi } from 'orca/worker'
import { claudeAgent } from './claude.ts'
import { GitCheckouts, matchClone } from './checkout.ts'
import { DEMO, DEMO_OTHER, LocalGitHub } from './demo.ts'
import { ghHosts, loginShellEnv, type Env } from './exec.ts'
import { GhCli, type GitHub, type Pull } from './github.ts'
import { listServers, McpClient, SignInNeeded, type Tool } from './mcp.ts'
import { matchTools, McpGitHub, missing, rank, type Picks, type Scan } from './mcp-github.ts'
import { LOGIN, sameLogin } from './state.ts'
import { Relay, type Notice, type Settings, type Snapshot } from './relay.ts'

const POLL_MS = 60_000
const DEMO_POLL_MS = 1500
type View = 'real' | 'you' | Mate
const MATES = ['dana', 'omer'] as const
type Mate = (typeof MATES)[number]
let relays: Relay[] = []
let timers: NodeJS.Timeout[] = []
let servers: McpClient[] = []

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const root = join(homedir(), '.pr-party')
  await mkdir(root, { recursive: true })
  let envPromise: Promise<Env> | null = null
  const env = () => (envPromise ??= loginShellEnv())

  const raw = async () => (await orca.host.call('settings.get')).settings as Record<string, unknown>
  const settings = async (): Promise<Settings> => {
    const s = await raw()
    return {
      team: String(s.team ?? '').split(/[\s,]+/).map((t) => t.replace(/^@/, '')).filter(Boolean),
      autoStart: s.autoStart !== false, notifyStart: s.notifyStart !== false, dailyRuns: Number(s.dailyRuns) || 20,
      testCommand: String(s.testCommand ?? ''), model: String(s.model ?? ''), allowUnknownEditor: s.allowUnknownEditor === true,
      nudgeHours: Number(s.nudgeHours ?? 2), collisions: s.collisions === 'off' || s.collisions === 'list' ? s.collisions : 'notify'
    }
  }
  const trust = async (login: string) => {
    if ((await settings()).team.some((t) => sameLogin(t, login))) return
    const team = [...(await settings()).team, login].join(', ')
    if (team.length > 500) throw new Error('Your list of teammates is full. Remove somebody in the plugin\u2019s settings.')
    await orca.host.call('settings.set', { key: 'team', value: team })
  }
  const store = (prefix: string) => ({
    get: (key: string) => orca.storage.get(prefix + key),
    set: async (key: string, value: unknown) => { await orca.storage.set(prefix + key, value as never) }
  })

  const localFolders = async () => {
    const { projects } = await orca.host.call('project.list')
    return projects.filter((p) => p.kind === 'git' && (p.hostId === null || p.hostId === 'local')).map((p) => p.path)
  }
  const findClone = async (pull: Pull) => matchClone(await localFolders().catch(() => []), pull, await env())

  // Panels are told that something changed, a few times a second at most, and then ask for it.
  let pending: NodeJS.Timeout | null = null
  const changed = () => {
    pending ??= setTimeout(() => {
      pending = null
      orca.panels.post('changed', {})
      void statusBar()
    }, 200)
  }
  const notify = (view: View) => (n: Notice) => {
    orca.panels.post('notice', { view, notice: n } as never)
    if (view !== 'real' && view !== 'you') return // the pretend teammates have no desktop
    void orca.host.call('notifications.show', { title: n.title.slice(0, 120), body: n.body.slice(0, 300) }).catch((e) => orca.log(`notification: ${e.message}`))
  }

  // The way to GitHub: `gh`, or one MCP server from the person's Claude Code settings, never both.
  const ghHost = async () => String((await raw()).githubHost ?? '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '') || 'github.com'
  const gh = new GhCli(env, ghHost)
  const chosen = async () => String((await raw()).mcpServer ?? '').trim()
  const connect = async (name: string): Promise<{ client: McpClient; tools: Tool[] }> => {
    const server = (await listServers(await env())).find((x) => x.name === name)
    if (!server) throw new Error(`"${name}" is not in your Claude Code settings.`)
    const client = new McpClient(server, await env())
    try { return { client, tools: await client.tools() } } catch (e) {
      client.close()
      if (e instanceof SignInNeeded) throw new Error(`${e.message} PR Party can only use a key that is in your Claude Code settings, and does not touch Claude Code's own sign-in.`)
      throw e
    }
  }
  const viaServer = async (name: string, picks: Picks): Promise<{ client: McpClient; github: McpGitHub }> => {
    const { client, tools } = await connect(name)
    const gaps = missing(matchTools(tools, picks))
    if (gaps.length) { client.close(); throw new Error(`"${name}" cannot do this for PR Party: ${gaps.map((g) => g.title.toLowerCase()).join(', ')}.`) }
    servers.push(client)
    return { client, github: new McpGitHub(name, client, tools, picks) }
  }
  let access: { name: string; client: McpClient; github: McpGitHub } | null = null
  let opening: Promise<GitHub> | null = null
  const github = async (): Promise<GitHub> => {
    const name = await chosen()
    if (access?.name === name) return access.github
    if (!name) return gh
    return (opening ??= (async () => {
      const picks = ((await orca.storage.get('mcp.picks')) as Record<string, Picks> | null)?.[name] ?? {}
      access?.client.close()
      access = { name, ...(await viaServer(name, picks)) }
      return access.github
    })().finally(() => { opening = null }))
  }
  const either = new Proxy({} as GitHub, {
    get: (_t, key: keyof GitHub) => async (...args: unknown[]) => ((await github())[key] as (...a: unknown[]) => unknown)(...args)
  })
  const real = new Relay({
    github: either,
    checkouts: new GitCheckouts(root, env, findClone, async () => !(await chosen())), agent: claudeAgent, store: store(''), settings, trust, env, notify: notify('real'), changed
  })
  await real.load()
  relays = [real]

  // "Try it alone": three people, one computer, a pretend GitHub. The agents are real.
  let demo: { sides: Record<'you' | Mate, Relay>; timer: NodeJS.Timeout } | null = null
  const account = String(process.env.USER ?? process.env.USERNAME ?? '')
  const person = LOGIN.test(account) && !MATES.some((m) => sameLogin(m, account)) ? account : 'alex'
  const demoDir = join(root, 'demo')
  const demoWorld = async () => new LocalGitHub(join(demoDir, 'github'), await env())
  const startDemo = async (world: LocalGitHub) => {
    const side = async (view: 'you' | Mate, team: string[]) => {
      const r = new Relay({
        github: world.as(view === 'you' ? person : view), checkouts: new GitCheckouts(join(demoDir, view), env, async () => null), agent: claudeAgent, store: store(`demo.${view}.`),
        settings: async () => ({ ...(await settings()), team, autoStart: true, testCommand: 'npm test' }), env,
        trust: async () => { throw new Error('The trial has two teammates, Dana and Omer') }, notify: notify(view), changed
      })
      await r.load()
      await r.tick()
      return r
    }
    for (const v of ['you', ...MATES]) await mkdir(join(demoDir, v), { recursive: true })
    world.runTests()
    const sides = { you: await side('you', [...MATES]), dana: await side('dana', [person]), omer: await side('omer', [person]) }
    const timer = setInterval(() => { for (const r of Object.values(sides)) void r.tick() }, DEMO_POLL_MS)
    demo = { sides, timer }
    relays = [real, ...Object.values(sides)]
    timers.push(timer)
  }
  const endDemo = async () => {
    if (!demo) return
    clearInterval(demo.timer)
    await Promise.all(Object.values(demo.sides).map((r) => r.close()))
    await Promise.all(['you', ...MATES].map((v) => orca.storage.delete(`demo.${v}.relay`)))
    demo = null
    relays = [real]
  }
  if (await orca.storage.get('demo.on')) {
    const world = await demoWorld()
    if (await world.open()) await startDemo(world)
  }

  const relayFor = (view: unknown): Relay => {
    return demo && (view === 'you' || MATES.includes(view as Mate)) ? demo.sides[view as 'you' | Mate] : real
  }

  let shown = ''
  const statusBar = async () => {
    const snap = (demo?.sides.you ?? real).snapshot()
    const s = summarize(snap)
    if (JSON.stringify(s) === shown) return
    shown = JSON.stringify(s)
    await orca.host.call('statusBar.update', { id: 'turn', ...s }).catch(() => {})
  }

  type Input = Record<string, unknown>
  const handle = (name: string, fn: (input: Input, relay: Relay) => unknown) =>
    orca.panels.handle(name, async (input) => {
      const i = (input && typeof input === 'object' ? input : {}) as Input
      return JSON.parse(JSON.stringify((await fn(i, relayFor(i.view))) ?? null))
    })
  const s = (v: unknown) => String(v ?? '')
  handle('state', async (_i, r) => ({ ...r.snapshot(), demo: demo !== null, server: await chosen(), host: await ghHost() }))
  handle('check', (_i, r) => r.sync())
  handle('send', async (i, r) => {
    await r.send({ repo: s(i.repo), number: Number(i.number) }, s(i.reviewer), s(i.focus))
  })
  handle('start', (i, r) => r.start(s(i.key)))
  handle('stop', (i, r) => r.stop(s(i.key)))
  handle('reviewers', (i, r) => r.changeReviewer(s(i.key), { ...(i.add ? { add: s(i.add).trim().replace(/^@/, '') } : {}), ...(i.remove ? { remove: s(i.remove) } : {}) }))
  handle('steer', (i, r) => r.steer(s(i.key), s(i.text)))
  handle('decide', (i, r) => {
    if (i.choice !== 'fix' && i.choice !== 'review' && i.choice !== 'done') throw new Error('Unknown choice')
    return r.decide(s(i.key), i.choice, s(i.note))
  })
  handle('clear-notices', (_i, r) => r.clearNotices())
  handle('add', (i, r) => r.add(s(i.link)))
  handle('people', (i, r) => r.people(s(i.repo)))
  handle('access', async () => ({ server: await chosen(), host: await ghHost(), hosts: await ghHosts(await env()), servers: (await listServers(await env())).map(({ name, from }) => ({ name, from })) }))
  const picked = (v: unknown): Picks => Object.fromEntries(Object.entries((v ?? {}) as object).filter((e) => typeof e[1] === 'string')) as Picks
  handle('access-tools', async (i) => {
    const saved = ((await orca.storage.get('mcp.picks')) as Record<string, Picks> | null)?.[s(i.server)]
    const { client, tools } = await connect(s(i.server))
    client.close()
    const picks = i.picks ? picked(i.picks) : saved ?? {}
    return { tools: tools.map((t) => t.name).sort(), rows: matchTools(tools, picks), picks }
  })
  // Asks every server for its list of tools, each with its own settings only. Runs when the person opens the page, never by itself.
  handle('access-scan', async () => {
    const saved = ((await orca.storage.get('mcp.picks')) as Record<string, Picks> | null) ?? {}
    const all = (await listServers(await env())).slice(0, 20)
    return rank(await Promise.all(all.map(async ({ name, from }): Promise<Scan> => {
      const picks = saved[name] ?? {}
      let timer: NodeJS.Timeout | undefined
      try {
        const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('It did not answer within 20 seconds.')), 20_000) })
        const { client, tools } = await Promise.race([connect(name), late])
        client.close()
        return { name, from, tools: tools.map((t) => t.name).sort(), rows: matchTools(tools, picks), picks, problem: null }
      } catch (e) {
        return { name, from, tools: [], rows: [], picks, problem: e instanceof Error ? e.message : String(e) }
      } finally { clearTimeout(timer) }
    })))
  })
  handle('collisions', async (i) => {
    if (i.mode !== 'notify' && i.mode !== 'list' && i.mode !== 'off') throw new Error('Unknown choice')
    await orca.host.call('settings.set', { key: 'collisions', value: i.mode })
    await Promise.all(relays.map((r) => r.reload()))
  })
  handle('access-use', async (i) => {
    const name = s(i.server)
    const host = s(i.host).trim().toLowerCase()
    if (!name && !/^[\w.-]+(:\d+)?$/.test(host)) throw new Error('Type the name of your GitHub host, such as github.example.com')
    if (!name) await new GhCli(env, async () => host).me() // says so when there is no login for it
    const moved = name !== (await chosen()) || (!name && host !== (await ghHost()))
    if (moved) real.forget()
    if (name) {
      // Two read-only questions first, so a server that cannot work is never chosen.
      const picks = picked(i.picks)
      const next = { name, ...(await viaServer(name, picks)) }
      try { await next.github.me(); await next.github.involvingMe() } catch (e) { next.client.close(); throw e }
      await orca.storage.set('mcp.picks', { ...((await orca.storage.get('mcp.picks')) as object | null), [name]: picks } as never)
      access?.client.close()
      access = next
    } else { access?.client.close(); access = null }
    if (!name) await orca.host.call('settings.set', { key: 'githubHost', value: host })
    await orca.host.call('settings.set', { key: 'mcpServer', value: name })
    await real.tick()
  })
  handle('accept', (i, r) => r.accept(s(i.key)))
  handle('decline', (i, r) => r.decline(s(i.key)))
  handle('demo', async (i) => {
    await endDemo()
    await orca.storage.set('demo.on', i.on === true)
    if (i.on !== true) return changed()
    const world = await demoWorld()
    await world.create({ ...DEMO, author: person })
    await world.add({ ...DEMO_OTHER, author: 'omer' })
    await startDemo(world)
    changed()
  })
  // Opens the agent's own session in an Orca terminal, in the folder it worked in.
  handle('open-session', async (i, r) => {
    const run = r.snapshot().items.find((x) => x.key === i.key)?.run
    if (!run?.sessionId || !run.dir) throw new Error('This agent has no session to open yet')
    if (!run.endedAt) throw new Error('Wait for the agent to finish, or stop it first')
    const here = await orca.host.call('workspace.readContext')
    const all = (await orca.host.call('workspace.list')).workspaces.filter((w) => w.hostId === null || w.hostId === 'local')
    const target = all.find((w) => w.id === here?.workspaceId) ?? all[0]
    if (!target) throw new Error('Open a workspace in Orca first')
    const { terminalId } = await orca.host.call('terminal.create', {
      workspaceId: target.id, title: `PR Party ${s(i.key)}`, command: `cd ${quote(run.dir)} && claude --resume ${quote(run.sessionId)}`
    })
    await orca.host.call('terminal.focus', { terminalId })
  })

  orca.commands.register('check-now', async () => {
    await real.sync()
    return summarize(real.snapshot()).tooltip
  })
  timers.push(setInterval(() => void real.tick(), POLL_MS))
  void real.tick()
}

export async function deactivate(): Promise<void> {
  for (const t of timers) clearInterval(t)
  timers = []
  for (const c of servers) c.close()
  servers = []
  await Promise.all(relays.map((r) => r.close()))
}

const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`

export function summarize(snap: Snapshot): { text: string; tone: 'neutral' | 'accent' | 'success' | 'warning'; tooltip: string } {
  const live = snap.items.filter((i) => i.state && i.pullState === 'open')
  const me = snap.me ?? ''
  const asked = snap.items.filter((i) => i.invite && i.pullState === 'open')
  const needs = [...asked, ...live.filter((i) => i.hold || (i.state!.turn === 'person' && i.state!.ask?.who.toLowerCase() === me.toLowerCase()))]
  const working = live.filter((i) => i.run && !i.run.endedAt)
  const ready = live.filter((i) => i.state!.turn === 'done' && i.gate?.status === 'ready')
  if (needs.length) return { text: `PR Party: ${needs.length} need${needs.length === 1 ? 's' : ''} you`, tone: 'warning', tooltip: needs.map((i) => i.key).join(', ') }
  if (working.length) return { text: `PR Party: ${working[0]!.run!.job === 'review' ? 'reviewing' : 'fixing'} #${working[0]!.number}`, tone: 'accent', tooltip: working.map((i) => i.key).join(', ') }
  if (ready.length) return { text: `PR Party: ${ready.length} ready`, tone: 'success', tooltip: ready.map((i) => i.key).join(', ') }
  return { text: 'PR Party', tone: 'neutral', tooltip: snap.trouble ? `PR Party: ${snap.trouble}`.slice(0, 250) : 'PR Party: nothing waits for you' }
}
