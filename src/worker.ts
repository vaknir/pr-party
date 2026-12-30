// Orca glue: timers, settings, notifications, the status bar, and what the panel can ask for.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import type { OrcaWorkerApi } from 'orca/worker'
import { claudeAgent } from './claude.ts'
import { GitCheckouts, matchClone } from './checkout.ts'
import { DEMO, LocalGitHub } from './demo.ts'
import { loginShellEnv, type Env } from './exec.ts'
import { GhCli, type Pull } from './github.ts'
import { LOGIN, sameLogin } from './state.ts'
import { Relay, type Notice, type Settings, type Snapshot } from './relay.ts'

const POLL_MS = 60_000
const DEMO_POLL_MS = 1500
type View = 'real' | 'you' | 'dana'
let relays: Relay[] = []
let timers: NodeJS.Timeout[] = []

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const root = join(homedir(), '.pr-relay')
  await mkdir(root, { recursive: true })
  let envPromise: Promise<Env> | null = null
  const env = () => (envPromise ??= loginShellEnv())

  const raw = async () => (await orca.host.call('settings.get')).settings as Record<string, unknown>
  const settings = async (): Promise<Settings> => {
    const s = await raw()
    return {
      team: String(s.team ?? '').split(/[\s,]+/).map((t) => t.replace(/^@/, '')).filter(Boolean),
      autoStart: s.autoStart !== false, notifyStart: s.notifyStart !== false, dailyRuns: Number(s.dailyRuns) || 20,
      testCommand: String(s.testCommand ?? ''), model: String(s.model ?? '')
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
    if (view === 'dana') return // the pretend teammate has no desktop
    void orca.host.call('notifications.show', { title: n.title.slice(0, 120), body: n.body.slice(0, 300) }).catch((e) => orca.log(`notification: ${e.message}`))
  }

  const real = new Relay({
    github: new GhCli(env, async () => String((await raw()).githubHost || 'github.com')),
    checkouts: new GitCheckouts(root, env, findClone), agent: claudeAgent, store: store(''), settings, trust, env, notify: notify('real'), changed
  })
  await real.load()
  relays = [real]

  // "Try it alone": two people, one computer, a pretend GitHub. The agents are real.
  let demo: { you: Relay; dana: Relay; timer: NodeJS.Timeout } | null = null
  const account = String(process.env.USER ?? process.env.USERNAME ?? '')
  const person = LOGIN.test(account) && account.toLowerCase() !== 'dana' ? account : 'alex'
  const demoDir = join(root, 'demo')
  const demoWorld = async () => new LocalGitHub(join(demoDir, 'github'), await env())
  const startDemo = async (world: LocalGitHub) => {
    const side = async (view: 'you' | 'dana', mate: string) => {
      const r = new Relay({
        github: world.as(view === 'you' ? person : view), checkouts: new GitCheckouts(join(demoDir, view), env, async () => null), agent: claudeAgent, store: store(`demo.${view}.`),
        settings: async () => ({ ...(await settings()), team: [mate], autoStart: true, testCommand: 'npm test' }), env,
        trust: async () => { throw new Error('The trial has only one teammate, Dana') }, notify: notify(view), changed
      })
      await r.load()
      await r.tick()
      return r
    }
    for (const v of ['you', 'dana']) await mkdir(join(demoDir, v), { recursive: true })
    const you = await side('you', 'dana')
    const dana = await side('dana', person)
    const timer = setInterval(() => { void you.tick(); void dana.tick() }, DEMO_POLL_MS)
    demo = { you, dana, timer }
    relays = [real, you, dana]
    timers.push(timer)
  }
  const endDemo = async () => {
    if (!demo) return
    clearInterval(demo.timer)
    await Promise.all([demo.you.close(), demo.dana.close()])
    await Promise.all(['you', 'dana'].map((v) => orca.storage.delete(`demo.${v}.relay`)))
    demo = null
    relays = [real]
  }
  if (await orca.storage.get('demo.on')) {
    const world = await demoWorld()
    if (await world.open()) await startDemo(world)
  }

  const relayFor = (view: unknown): Relay => {
    if (view === 'you' && demo) return demo.you
    if (view === 'dana' && demo) return demo.dana
    return real
  }

  let shown = ''
  const statusBar = async () => {
    const snap = (demo?.you ?? real).snapshot()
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
  handle('state', (_i, r) => ({ ...r.snapshot(), demo: demo !== null }))
  handle('check', (_i, r) => r.tick())
  handle('send', async (i, r) => {
    await r.send({ repo: s(i.repo), number: Number(i.number) }, s(i.reviewer), s(i.focus))
  })
  handle('start', (i, r) => r.start(s(i.key)))
  handle('stop', (i, r) => r.stop(s(i.key)))
  handle('steer', (i, r) => r.steer(s(i.key), s(i.text)))
  handle('decide', (i, r) => {
    if (i.choice !== 'fix' && i.choice !== 'review' && i.choice !== 'done') throw new Error('Unknown choice')
    return r.decide(s(i.key), i.choice, s(i.note))
  })
  handle('clear-notices', (_i, r) => r.clearNotices())
  handle('people', (i, r) => r.people(s(i.repo)))
  handle('accept', (i, r) => r.accept(s(i.key)))
  handle('decline', (i, r) => r.decline(s(i.key)))
  handle('demo', async (i) => {
    await endDemo()
    await orca.storage.set('demo.on', i.on === true)
    if (i.on !== true) return changed()
    const world = await demoWorld()
    await world.create({ ...DEMO, author: person })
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
      workspaceId: target.id, title: `Relay ${s(i.key)}`, command: `cd ${quote(run.dir)} && claude --resume ${quote(run.sessionId)}`
    })
    await orca.host.call('terminal.focus', { terminalId })
  })

  orca.commands.register('check-now', async () => {
    await real.tick()
    return summarize(real.snapshot()).tooltip
  })
  timers.push(setInterval(() => void real.tick(), POLL_MS))
  void real.tick()
}

export async function deactivate(): Promise<void> {
  for (const t of timers) clearInterval(t)
  timers = []
  await Promise.all(relays.map((r) => r.close()))
}

const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`

export function summarize(snap: Snapshot): { text: string; tone: 'neutral' | 'accent' | 'success' | 'warning'; tooltip: string } {
  const live = snap.items.filter((i) => i.state && i.pullState === 'open')
  const me = snap.me ?? ''
  const asked = snap.items.filter((i) => i.invite && i.pullState === 'open')
  const needs = [...asked, ...live.filter((i) => i.hold || (i.state!.turn === 'person' && i.state!.ask?.who.toLowerCase() === me.toLowerCase()))]
  const working = live.filter((i) => i.run && !i.run.endedAt)
  const ready = live.filter((i) => i.state!.turn === 'done')
  if (needs.length) return { text: `Relay: ${needs.length} need${needs.length === 1 ? 's' : ''} you`, tone: 'warning', tooltip: needs.map((i) => i.key).join(', ') }
  if (working.length) return { text: `Relay: ${working[0]!.run!.job === 'review' ? 'reviewing' : 'fixing'} #${working[0]!.number}`, tone: 'accent', tooltip: working.map((i) => i.key).join(', ') }
  if (ready.length) return { text: `Relay: ${ready.length} ready`, tone: 'success', tooltip: ready.map((i) => i.key).join(', ') }
  return { text: 'Relay', tone: 'neutral', tooltip: snap.trouble ? `PR Relay: ${snap.trouble}`.slice(0, 250) : 'PR Relay: nothing waits for you' }
}
