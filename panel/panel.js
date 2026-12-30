// Draws what the worker knows. Everything from a pull request is set as text, never as HTML.
const orca = window.orca
const ui = { people: {}, view: null, page: 'list', key: null, data: null, draft: {}, seen: Date.now(), busy: false }
try { Object.assign(ui, JSON.parse(sessionStorage.getItem('ui') ?? '{}')) } catch { /* a fresh start */ }

// --- a very small renderer: builds elements, then moves the changes into the page, so inputs
// keep their text and animations keep running
const SVG = 'http://www.w3.org/2000/svg'
function h(tag, props = {}, ...kids) {
  const el = tag === 'svg' || tag === 'path' ? document.createElementNS(SVG, tag) : document.createElement(tag)
  for (const [k, v] of Object.entries(props ?? {})) {
    if (k.startsWith('on')) (el.__on ??= {})[k.slice(2)] = v
    else if (v === true) el.setAttribute(k, '')
    else if (v !== false && v != null) el.setAttribute(k, v)
  }
  for (const kid of kids.flat(9)) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)))
  listen(el)
  return el
}
function listen(el) {
  for (const type of Object.keys(el.__on ?? {})) {
    if ((el.__has ??= new Set()).has(type)) continue
    el.__has.add(type)
    el.addEventListener(type, (e) => el.__on?.[type]?.(e))
  }
}
function morph(from, to) {
  if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName || from.getAttribute?.('data-id') !== to.getAttribute?.('data-id')) return from.replaceWith(to)
  if (from.nodeType === 3) { if (from.data !== to.data) from.data = to.data; return }
  for (const { name } of [...from.attributes]) if (!to.hasAttribute(name) && !(name === 'open' && from.nodeName === 'DETAILS')) from.removeAttribute(name)
  for (const { name, value } of to.attributes) if (from.getAttribute(name) !== value && !(name === 'open' && from.nodeName === 'DETAILS')) from.setAttribute(name, value)
  from.__on = to.__on
  listen(from)
  const next = [...to.childNodes]
  const now = [...from.childNodes]
  next.forEach((n, i) => (now[i] ? morph(now[i], n) : from.append(n)))
  now.slice(next.length).forEach((n) => n.remove())
}

const PATHS = {
  back: 'M15 5l-7 7 7 7', cross: 'M6 6l12 12M18 6L6 18', bell: 'M6 9a6 6 0 0 1 12 0c0 6 2 7 2 7H4s2-1 2-7M10 20a2 2 0 0 0 4 0', send: 'M5 12h14M13 6l6 6-6 6',
  check: 'M5 12.5l4.5 4.5L19 7.5', ring: 'M12 5a7 7 0 1 0 0 14 7 7 0 0 0 0-14', out: 'M9 6h9v9M18 6L7 17', refresh: 'M20 11a8 8 0 1 0-2.3 6.3M20 5v6h-6',
  read: 'M6 4h8l4 4v12H6zM14 4v4h4', search: 'M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12M20 20l-4.7-4.7', edit: 'M4 20l1-4L16 5l3 3L8 19z', say: 'M5 6h14v9H11l-4 4v-4H5z', you: 'M12 5v14M5 12h14', step: 'M12 7v5l3 2M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16'
}
const icon = (name, size = 16) => h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }, h('path', { d: PATHS[name] }))

// --- words
const same = (a, b) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase()
const me = () => ui.data?.me ?? ''
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const agentOf = (login) => (same(login, me()) ? 'Your agent' : `${cap(login)}'s agent`)
const nameOf = (login) => (same(login, me()) ? 'You' : cap(login))
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`
function ago(t) {
  const s = Math.max(0, (Date.now() - t) / 1000)
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)} min`
  if (s < 86400) return `${Math.floor(s / 3600)} h`
  return plural(Math.floor(s / 86400), 'day')
}
const live = (i) => i.run && !i.run.endedAt
const names = (list) => list.map(cap).join(list.length === 2 ? ' and ' : ', ')
const agentsOf = (list) => (list.length === 1 ? agentOf(list[0]) : `${list.map((l) => `${cap(l)}'s`).join(list.length === 2 ? ' and ' : ', ')} agents`)
const inState = (s, status) => s.reviews.filter((r) => r.status === status).map((r) => r.login)
const agentAtWork = (s) => s.working || s.reviews.some((r) => r.status === 'working')
const asksMe = (i) => i.state?.turn === 'person' && (same(i.state.ask?.who, me()))
const lastStep = (i) => i.run?.activity.at(-1)
const stepText = (a) => ({ read: `Reading ${a.text}`, search: `Searching ${a.text}`, edit: `Editing ${a.text}`, you: `You asked: ${a.text}` })[a.kind] ?? a.text

function groupOf(i) {
  if (i.invite) return 'you'
  if (i.hold || asksMe(i)) return 'you'
  if (live(i) || agentAtWork(i.state)) return 'working'
  if (i.state.turn === 'done') return i.gate?.status === 'ready' ? 'done' : i.gate?.status === 'waiting' ? 'waiting' : 'reviewed'
  return 'waiting'
}
function headline(i) {
  const s = i.state
  if (i.invite) return `Accept from ${i.invite.from}?`
  if (i.hold) return i.hold.kind === 'login' ? 'Claude Code needs you to sign in' : i.hold.kind === 'stopped' ? 'You stopped your agent' : i.hold.kind === 'error' ? 'Your agent could not finish' : 'Your turn to start'
  if (s.turn === 'done') return { ready: `Ready for ${same(s.author, me()) ? 'you' : cap(s.author)} to merge`, waiting: 'Reviewed, now the checks', failed: 'Reviewed, but a check failed', conflict: 'Reviewed, but it conflicts', changed: 'New commits since the review', unknown: 'Reviewed, checks not known' }[i.gate?.status] ?? 'Reviewed'
  if (s.turn === 'person') return asksMe(i) ? 'Your call' : `Waiting for ${cap(s.ask.who)} to decide`
  const what = s.repair ? (s.repair.kind === 'checks' ? ' a failed check' : ' the conflict') : ''
  if (live(i)) return `Your agent is ${i.run.job === 'review' ? 'reviewing' : `fixing${what}`}`
  if (s.turn === 'author') return s.working ? `${agentOf(s.author)} is fixing${what}` : same(s.author, me()) ? 'Your agent is up next' : `Waiting for ${cap(s.author)}'s agent to fix`
  const waiting = inState(s, 'waiting')
  const working = inState(s, 'working')
  if (waiting.some((l) => same(l, me()))) return 'Your agent is up next'
  if (working.length) return `${agentsOf(working)} ${working.length > 1 ? 'are' : 'is'} reviewing`
  return waiting.length ? `Waiting for ${agentsOf(waiting)} to start` : 'Putting the reviews together'
}
/** Everybody who can act now. */
const holders = (s) => (s.turn === 'reviewer' ? s.reviews.filter((r) => r.status === 'waiting' || r.status === 'working').map((r) => r.login) : s.turn === 'author' ? [s.author] : s.turn === 'person' ? [s.ask.who] : [])

// --- parts
const isMate = () => ui.view === 'dana' || ui.view === 'omer'
const initials = (login) => login.charAt(0).toUpperCase()
function track(i, big) {
  const s = i.state ?? { author: i.author, reviewers: [me()], reviews: [{ login: me(), status: 'waiting' }], turn: 'reviewer' }
  const at = holders(s)
  const right = at.length > 0 && !at.some((l) => same(l, s.author))
  const cls = ['track', big && 'big', right && 'at-right', (live(i) || agentAtWork(s)) && 'working', s.turn === 'done' && (i.gate?.status === 'ready' ? 'finished' : i.gate?.status === 'waiting' ? 'checking' : 'checking still'), s.reviewers.length > 1 && (s.reviewers.length > 2 ? 'three' : 'two')].filter(Boolean).join(' ')
  const person = (login) => h('span', { class: `who${at.some((l) => same(l, login)) ? ' on' : ''}`, 'data-id': login }, initials(login))
  const shown = s.reviewers.slice(0, s.reviewers.length > 3 ? 2 : 3)
  const crew = s.reviewers.length > 1 ? h('span', { class: 'crew' }, shown.map(person), s.reviewers.length > 3 && h('span', { class: 'who' }, `+${s.reviewers.length - 2}`)) : person(s.reviewers[0])
  return h('div', { class: cls, role: 'img', 'aria-label': headline(i) }, person(s.author), h('span', { class: 'lane' }, h('span', { class: 'baton' })), crew)
}
const button = (label, onclick, cls = '', extra = {}) => h('button', { class: `btn ${cls}`, type: 'button', onclick, ...extra }, label)

function card(i) {
  const step = live(i) && lastStep(i)
  return h('button', { class: 'card', type: 'button', 'data-id': i.key, onclick: () => go('one', i.key) },
    h('h3', {}, i.title), h('span', { class: 'mono soft' }, i.key), track(i),
    h('div', { class: 'status' }, h('span', {}, step && step.kind !== 'say' ? stepText(step) : headline(i)), h('time', { class: 'soft' }, ago(Date.parse(i.state?.updatedAt ?? i.invite.sentAt)))))
}

function listPage(d) {
  const items = d.items.filter((i) => (i.state || i.invite) && i.pullState === 'open')
  const groups = [['you', 'Needs you'], ['working', 'Agents working'], ['waiting', 'Waiting'], ['reviewed', 'Reviewed'], ['done', 'Ready to merge']]
  if (!items.length) return emptyPage(d)
  return h('main', { class: 'page', 'data-id': `list-${ui.view}` }, groups.map(([id, title]) => {
    const rows = items.filter((i) => groupOf(i) === id)
    return rows.length > 0 && h('section', { class: `group ${id}`, 'data-id': id }, h('h2', {}, title), rows.map(card))
  }), collisionsPart(d.collisions, 'group'), endTrial(d), collisionsOff(d), accessLine(d))
}
const through = (d) => (d.server ? `Reads GitHub through the MCP server “${d.server}”` : `Reads ${d.host} through gh`) + (d.me ? ` as ${d.me}. ` : '. ')
const accessLine = (d) => ui.view === 'real' && h('p', { class: 'access-line soft', 'data-id': 'access' }, through(d), h('button', { type: 'button', onclick: openAccess }, 'Change'))
const endTrial = (d) => d.demo && h('div', { class: 'alone', 'data-id': 'end' }, button('End the trial', () => act('demo', { on: false }).then(() => view('real')), 'small'))
function emptyPage(d) {
  const track0 = h('div', { class: 'track at-right working', 'aria-hidden': 'true' }, h('span', { class: 'who' }, 'A'), h('span', { class: 'lane' }, h('span', { class: 'baton' })), h('span', { class: 'who' }, 'B'))
  return h('main', { class: 'page', 'data-id': `empty-${ui.view}` },
    h('div', { class: 'empty' }, track0, h('h2', {}, 'Hand a pull request to a teammate\u2019s agent'),
      h('p', {}, 'It reviews, yours fixes, and you both see whose turn it is. A person always merges.'),
      !isMate() && button('Send a pull request', () => go('send'), 'go')),
    collisionsPart(d.collisions, 'group'),
    endTrial(d),
    !d.demo && h('div', { class: 'alone', 'data-id': 'try' }, h('b', {}, 'Try it alone first'),
      h('p', {}, 'A made-up project with a real bug, and two pretend teammates, Dana and Omer. All sides run your own Claude Code, about three short runs, or five with both reviewers. Nothing goes to GitHub.'),
      button(ui.busy === 'demo' ? 'Setting up…' : 'Start the trial', () => act('demo', { on: true }).then((ok) => ok && view('you')), 'small', { disabled: ui.busy === 'demo' })), collisionsOff(d), accessLine(d))
}

function livePart(i) {
  const rows = (i.run?.activity ?? []).slice(live(i) ? -5 : -4)
  if (!live(i)) return null
  return h('div', { class: 'live now' }, h('ul', {}, rows.length ? rows.map((a) => h('li', { class: `a-${a.kind}` }, icon(a.kind, 15), h('span', { class: 'txt' }, stepText(a)))) : h('li', {}, icon('step', 15), h('span', { class: 'txt' }, 'Starting'))))
}
function askBox(i, placeholder, label) {
  const key = `steer:${i.key}`
  const submit = async (e) => {
    e.preventDefault()
    const text = ui.draft[key]?.trim()
    if (!text) return
    const when = await act('steer', { key: i.key, text }, true)
    if (when === null) return
    ui.draft[key] = ''
    e.target.querySelector('input').value = ''
    if (when === 'next') toast({ tone: 'info', title: 'Noted for your agent\u2019s next turn', body: text })
  }
  return h('form', { class: 'ask', onsubmit: submit }, h('input', { 'aria-label': label, placeholder, maxlength: 600, oninput: (e) => { ui.draft[key] = e.target.value } }), h('button', { class: 'btn small', type: 'submit' }, 'Add'))
}

function decision(i) {
  const s = i.state
  const key = `note:${i.key}`
  const choose = (choice) => act('decide', { key: i.key, choice, note: ui.draft[key] ?? '' }).then((ok) => { if (ok) ui.draft[key] = '' })
  const unsettled = s.findings.some((f) => f.status !== 'fixed')
  return [
    h('div', { class: 'ask' }, h('input', { 'aria-label': 'Note for the agent', placeholder: 'Add a note for the agent (optional)', maxlength: 600, oninput: (e) => { ui.draft[key] = e.target.value } })),
    s.repair ? h('div', { class: 'row' }, button(s.repair.kind === 'conflict' ? 'Let my agent resolve it' : 'Let my agent try', () => choose('fix'), 'go'), button('Leave it to me', () => choose('done')))
      : h('div', { class: 'row' }, unsettled && button('Fix it', () => choose('fix'), 'go'), button('Review again', () => choose('review')), button('Accept as it is', () => choose('done')))
  ]
}

function invitePage(i) {
  const from = i.invite.from
  return h('main', { class: 'page', 'data-id': `invite-${i.key}` },
    h('div', { class: 'head' }, h('h2', {}, i.title)),
    h('section', { class: 'stage you' }, track(i, true),
      h('div', { class: 'names' }, h('div', {}, h('b', {}, from), h('div', { class: 'soft' }, 'author')), h('div', {}, h('b', {}, 'You'), h('div', { class: 'soft' }, 'reviewer'))),
      h('p', { class: 'say' }, `Accept from ${from}?`),
      h('p', {}, `${from} wants your agent to review this. If you accept, their hand-offs start your agent from now on. You can undo that in the plugin\u2019s settings.`),
      h('div', { class: 'row' }, button(`Accept ${from}`, () => act('accept', { key: i.key }), 'go'), button('Not now', () => act('decline', { key: i.key }).then((ok) => ok && go('list'))))),
    i.invite.focus.length > 0 && h('section', { class: 'part focus' }, h('h3', {}, 'They ask to focus on'), h('ul', {}, i.invite.focus.map((t) => h('li', {}, t)))))
}

function onePage(d) {
  const i = d.items.find((x) => x.key === ui.key)
  if (i?.invite) return invitePage(i)
  if (!i?.state) return h('main', { class: 'page' }, h('div', { class: 'empty' }, h('h2', {}, 'This pull request is no longer here'), h('p', {}, 'It was merged, closed, or its status comment was removed.'), button('Back to the list', () => go('list'))))
  const s = i.state
  const mine = same(s.author, me())
  const later = !live(i) && s.turn !== 'done' && s.turn !== 'person' && !i.hold
  const sub = i.hold ? i.hold.text : s.turn === 'person' ? s.ask.why : s.turn === 'done' && i.gate ? i.gate.text : s.summary
  const open = s.findings.filter((f) => f.status !== 'fixed').length
  const list = (items, cls, mark) => h('ul', { class: `ticks ${cls}` }, items.map((t) => h('li', {}, icon(mark, 16), h('span', {}, t))))
  return h('main', { class: 'page', 'data-id': i.key },
    h('div', { class: 'head' }, h('h2', {}, i.title)),
    h('section', { class: `stage ${i.hold || asksMe(i) ? 'you' : s.turn === 'done' && i.gate?.status === 'ready' ? 'finished' : ''}` },
      track(i, true),
      h('div', { class: 'names' }, h('div', {}, h('b', {}, nameOf(s.author)), h('div', { class: 'soft' }, 'author')), h('div', { class: 'rounds' }, `Round ${s.round} of ${s.maxRounds}`), h('div', {}, h('b', {}, s.reviewers.length > 1 ? `${s.reviewers.length} people` : nameOf(s.reviewers[0])), h('div', { class: 'soft' }, s.reviewers.length > 1 ? 'reviewers' : 'reviewer'))),
      h('p', { class: 'say' }, headline(i)), sub && !live(i) && h('p', {}, cap(sub)),
      livePart(i),
      live(i) && askBox(i, 'Also check…', 'Something else the agent should look at'),
      later && askBox(i, 'Add something for your agent\u2019s next turn', 'Something for your agent\u2019s next turn'),
      asksMe(i) && !live(i) && decision(i),
      h('div', { class: 'row' },
        i.hold && button(i.hold.kind === 'error' || i.hold.kind === 'login' || i.hold.kind === 'stopped' ? 'Try again' : 'Start my agent', () => act('start', { key: i.key }), 'go'),
        (s.turn === 'done' || (s.repair && asksMe(i))) && ui.view === 'real' && button('Open the pull request', () => orca.shell?.openExternal(i.url), 'main'),
        s.turn === 'done' && mine && i.headSha !== s.reviewedSha && button('Send again', () => { ui.draft.pr = i.key; ui.draft.to = s.reviewers[0]; go('send') }),
        live(i) && button('Stop', () => act('stop', { key: i.key }), 'small'),
        !live(i) && i.run?.sessionId && button('Open in Claude Code', () => act('open-session', { key: i.key }), 'small'))),
    reviewersPart(d, i),
    checksPart(i),
    collisionsPart(d.collisions.filter((c) => c.repo === i.repo && (c.first.number === i.number || c.second.number === i.number)), 'part'),
    s.focus.length > 0 && h('section', { class: 'part focus' }, h('h3', {}, 'Asked to focus on'), h('ul', {}, s.focus.map((f) => h('li', {}, f.text, ' ', h('span', { class: 'soft' }, nameOf(f.by)))))),
    s.findings.length > 0 && h('section', { class: 'part' }, h('h3', {}, 'Findings', h('span', { class: 'soft' }, open ? `${open} open` : 'all settled')), s.findings.map(finding)),
    s.checked.length > 0 && h('section', { class: 'part' }, h('h3', {}, 'Checked'), list(s.checked, '', 'check')),
    s.notChecked.length > 0 && h('section', { class: 'part' }, h('h3', {}, 'Not checked'), list(s.notChecked, 'not', 'ring')),
    stepsPart(i))
}
// --- who reviews, how far each one is, and changing that
const isLate = (d, r) => d.settings.nudgeHours > 0 && (r.status === 'waiting' || r.status === 'working') && r.since && Date.now() - Date.parse(r.since) > d.settings.nudgeHours * 3_600_000
const when = (t) => { const a = ago(Date.parse(t)); return a === 'now' ? 'just now' : `${a} ago` }
function reviewLine(r) {
  const left = r.open ? `${plural(r.open, 'finding')} open` : 'nothing left to raise'
  if (r.status === 'waiting') return `Not started yet${r.since ? `, asked ${when(r.since)}` : ''}`
  if (r.status === 'working') return `Reviewing${r.since ? `, started ${when(r.since)}` : ''}`
  return cap(r.status === 'next' ? (r.open ? left : 'looks again in the next round') : left) + (r.status === 'finished' && r.since ? `, finished ${when(r.since)}` : '')
}
function reviewersPart(d, i) {
  const s = i.state
  const mine = same(s.author, me())
  const edit = ui.edit?.key === i.key ? ui.edit : null
  const close = () => { ui.edit = null; draw() }
  const open = (remove) => () => { ui.edit = edit && edit.remove === remove ? null : { key: i.key, remove, to: '' }; draw(); document.getElementById('reviewer')?.focus() }
  const apply = async (change) => { if (await act('reviewers', { key: i.key, ...change })) close() }
  const form = () => {
    suggest(i.repo)
    const people = (ui.people[i.repo] ?? d.settings.team).filter((t) => ![me(), i.author, ...s.reviewers].some((l) => same(t, l)))
    const typed = edit.to.trim().replace(/^@/, '')
    const shown = people.filter((t) => t.toLowerCase().includes(typed.toLowerCase())).slice(0, 6)
    const submit = (e) => { e.preventDefault(); if (typed) void apply({ add: people.find((t) => same(t, typed)) ?? typed, ...(edit.remove ? { remove: edit.remove } : {}) }) }
    return h('form', { class: 'swap', 'data-id': `swap-${edit.remove ?? ''}`, onsubmit: submit },
      h('div', { class: 'ask handle' }, h('span', { class: 'soft', 'aria-hidden': 'true' }, '@'),
        h('input', { id: 'reviewer', 'aria-label': 'GitHub username', placeholder: 'GitHub username', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', maxlength: 100, oninput: (e) => { edit.to = e.target.value; draw() } })),
      shown.length > 0 && h('div', { class: 'chips' }, shown.map((t) => h('button', { type: 'button', 'data-id': t, 'aria-pressed': String(same(t, typed)), onclick: () => { edit.to = t; document.getElementById('reviewer').value = t; draw() } }, h('span', { class: 'who' }, initials(t)), t))),
      h('p', { class: 'hint' }, edit.remove ? `Takes over from ${cap(edit.remove)}, with the findings that are still open. If ${cap(edit.remove)}'s agent is running, it stops.` : 'Reviews next to the others. Your agent waits for everybody, then fixes everything at once.'),
      h('div', { class: 'row' }, h('button', { class: 'btn go small', type: 'submit', disabled: !typed || ui.busy === 'reviewers' }, ui.busy === 'reviewers' ? 'Asking…' : edit.remove ? 'Change' : 'Add'),
        button('Cancel', close, 'small'), edit.remove && s.reviewers.length > 1 && button(`Remove ${cap(edit.remove)}`, () => apply({ remove: edit.remove }), 'small quiet')))
  }
  return h('section', { class: 'part', 'data-id': 'reviewers' },
    h('h3', {}, s.reviewers.length > 1 ? 'Reviewers' : 'Reviewer', mine && s.reviewers.length < 5 && h('button', { class: 'link', type: 'button', onclick: open(null) }, 'Add')),
    edit && !edit.remove && form(),
    h('ul', { class: 'people' }, s.reviews.map((r) => h('li', { 'data-id': r.login, class: `${r.status}${isLate(d, r) ? ' late' : ''}` },
      h('span', { class: 'who' }, r.status === 'finished' && !r.open ? icon('check', 13) : initials(r.login)),
      h('div', {}, h('b', {}, nameOf(r.login)), h('p', {}, reviewLine(r))),
      mine && h('button', { class: 'link', type: 'button', 'aria-label': `Change ${r.login}`, onclick: open(r.login) }, 'Change'),
      edit?.remove === r.login && form()))))
}
// Measured with a trial merge: what conflicts, and what merges but changes the same function.
const MODES = [['notify', 'Notify me'], ['list', 'Only list'], ['off', 'Off']]
const setMode = (mode) => act('collisions', { mode }).then((ok) => { if (ok && mode === 'off') { ui.tune = false; toast({ tone: 'info', title: 'Conflict warnings are off', body: 'Turn them on again at the end of the list.' }) } draw() })
const collisionsOff = (d) => d.settings.collisions === 'off' && h('p', { class: 'access-line soft', 'data-id': 'collisions-off' }, 'Conflict warnings are off. ', h('button', { type: 'button', onclick: () => setMode('notify') }, 'Turn on'))
function collisionsPart(list, cls) {
  const mode = ui.data.settings.collisions ?? 'notify'
  const tune = h('button', { class: 'link', type: 'button', 'aria-expanded': String(Boolean(ui.tune)), onclick: () => { ui.tune = !ui.tune; draw() } }, 'Warnings')
  const choices = ui.tune && h('div', { class: 'seg wide', role: 'group', 'aria-label': 'Conflict warnings' }, MODES.map(([v, label]) => h('button', { type: 'button', 'aria-pressed': String(v === mode), onclick: () => v !== mode && setMode(v) }, label)))
  const hard = list.filter((c) => c.conflicts.length)
  const soft = list.filter((c) => !c.conflicts.length)
  const many = (l) => (l.length > 3 ? `${l.slice(0, 2).join(', ')} and ${l.length - 2} more` : names2(l))
  const row = (c) => {
    const pr = (p, n) => h('button', { type: 'button', class: 'pull', title: p.title, onclick: () => orca.shell?.openExternal(p.url), disabled: ui.view !== 'real' }, h('i', {}, n), h('span', { class: 'mono' }, `#${p.number}`), h('span', { class: 'title' }, p.title))
    const fns = many([...new Set(c.functions.map((f) => f.name))])
    return h('li', { 'data-id': `${c.repo}${c.first.number}-${c.second.number}`, class: c.conflicts.length ? 'hard' : '' }, pr(c.first, '1'), pr(c.second, '2'),
      h('p', {}, c.conflicts.length ? (c.smooth ? `${c.why} The other way round they conflict in ${many(c.conflicts)}.` : `They conflict in ${many(c.conflicts)}. Merge #${c.first.number} first. ${c.why}`) : `Git can merge both, but both change ${fns}. Test them together.`))
  }
  const section = (title, rows, note) => rows.length > 0 && h('section', { class: `${cls} collide`, 'data-id': title }, h(cls === 'part' ? 'h3' : 'h2', {}, title, tune), choices, note && h('p', { class: 'soft hint-line' }, note), h('ul', {}, rows.map(row)))
  return [section('Will conflict', hard), soft.length > 0 && h('details', { class: `${cls} collide`, 'data-id': 'soft' }, h('summary', {}, `Same function changed (${soft.length})`), !hard.length && h('div', { class: 'tune' }, tune, choices), h('ul', {}, soft.map(row)))]
}
const names2 = (l) => l.join(l.length === 2 ? ' and ' : ', ')
function checksPart(i) {
  const all = i.gate?.checks ?? []
  if (!all.length) return null
  const rank = { failed: 0, running: 1, passed: 2 }
  const rows = [...all].sort((a, b) => rank[a.state] - rank[b.state])
  const shown = ui.allChecks === i.key ? rows : rows.slice(0, Math.max(4, rows.filter((c) => c.state !== 'passed').length))
  return h('section', { class: 'part', 'data-id': 'checks' }, h('h3', {}, 'Checks', rows.length > shown.length && h('button', { class: 'link', type: 'button', onclick: () => { ui.allChecks = i.key; draw() } }, `Show all ${rows.length}`)),
    h('ul', { class: 'ci' }, shown.map((c) => h('li', { class: c.state }, c.state === 'running' ? ring(null) : icon(c.state === 'passed' ? 'check' : 'cross', 14), h('span', {}, c.name),
      c.url && ui.view === 'real' && c.state !== 'passed' ? h('button', { class: 'link', type: 'button', 'aria-label': `Open ${c.name}`, onclick: () => orca.shell?.openExternal(c.url) }, 'Open') : h('span', { class: 'soft' }, { passed: 'Passed', failed: 'Failed', running: 'Running' }[c.state])))))
}
const STEP = {
  asked: (w) => (same(w, me()) ? 'You were asked to review' : `${cap(w)} was asked to review`), started: (w) => `${agentOf(w)} started reviewing`, reviewed: (w) => `${agentOf(w)} finished the review`,
  fixing: (w) => `${agentOf(w)} started fixing`, fixed: (w) => `${agentOf(w)} pushed the fix`, removed: (w) => (same(w, me()) ? 'You were taken off' : `${cap(w)} was taken off`), decided: (w) => `${nameOf(w)} decided`
}
function stepsPart(i) {
  const log = i.state.log
  if (!log.length) return null
  const all = ui.allSteps === i.key
  const today = new Date().toDateString()
  const clock = (t) => { const x = new Date(t); return (x.toDateString() === today ? '' : `${x.toLocaleDateString([], { day: 'numeric', month: 'short' })} `) + x.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }
  return h('section', { class: 'part', 'data-id': 'steps' }, h('h3', {}, 'Steps', log.length > 6 && h('button', { class: 'link', type: 'button', onclick: () => { ui.allSteps = all ? null : i.key; draw() } }, all ? 'Show fewer' : `Show all ${log.length}`)),
    h('ol', { class: 'steps' }, (all ? log : log.slice(-6)).map((x) => h('li', {}, h('time', {}, clock(x.at)), h('span', {}, STEP[x.what](x.who))))))
}
function finding(f) {
  const label = { open: { blocker: 'Blocker', major: 'Major', minor: 'Minor' }[f.severity], fixed: 'Fixed', disputed: 'Disputed' }[f.status]
  return h('details', { class: 'finding', 'data-id': f.id, open: f.status === 'disputed' }, h('summary', {}, h('b', {}, f.title), h('span', { class: `tag ${f.status}` }, label), f.file && h('span', { class: 'mono' }, f.file + (f.line ? `:${f.line}` : ''))),
    h('div', { class: 'body' }, h('p', {}, f.detail), f.reply && h('p', { class: 'reply' }, f.reply)))
}

function suggest(repo) {
  if (repo in ui.people) return
  ui.people[repo] = undefined // asked; the earlier teammates show until the answer is there
  orca.plugin.request('people', { view: ui.view, repo }, { timeoutMs: 60000 }).then((p) => { ui.people[repo] = p; draw() }).catch(() => {})
}
function nothingToSend(d) {
  if (d.trouble) return h('p', { class: 'soft' }, 'PR Party could not read your pull requests from GitHub.')
  if (!d.checkedAt) return h('p', { class: 'soft' }, 'Looking for your pull requests…')
  const busy = d.items.some((i) => (i.mine || same(i.author, me())) && i.pullState === 'open' && i.state)
  return h('div', { class: 'none' },
    h('b', {}, busy ? 'Your open pull requests are all with a teammate already' : 'No open pull requests found'),
    h('p', {}, 'Looked for pull requests by ', h('strong', {}, me()), d.server ? ' through ' : ' on ', h('strong', {}, d.server || d.host), '. One you just opened can take a minute to show up.'),
    d.gaps.map((g) => h('p', {}, g)),
    ui.view === 'real' && h('div', { class: 'row' }, button(d.server ? 'Change server' : 'Change GitHub', openAccess, 'small')))
}
function linkBox(some) {
  const submit = async (e) => {
    e.preventDefault()
    const el = e.target.querySelector('input')
    if (!el.value.trim()) return
    const key = await act('add', { link: el.value }, true)
    if (key === null) return
    el.value = ''
    ui.draft.pr = key
    draw()
  }
  return h('form', { class: 'ask', onsubmit: submit }, h('input', { 'aria-label': 'Link of a pull request', placeholder: some ? 'Another one? Paste its link' : 'Paste a pull request link', autocomplete: 'off', spellcheck: 'false', maxlength: 500 }), h('button', { class: 'btn small', type: 'submit', disabled: ui.busy === 'add' }, ui.busy === 'add' ? 'Adding…' : 'Add'))
}
function sendPage(d) {
  const mine = d.items.filter((i) => (i.mine || same(i.author, me())) && i.pullState === 'open' && (!i.state || i.state.turn === 'done'))
  if (!mine.some((i) => i.key === ui.draft.pr)) ui.draft.pr = mine[0]?.key
  const repo = mine.find((i) => i.key === ui.draft.pr)?.repo
  if (repo) suggest(repo)
  const people = (ui.people[repo] ?? d.settings.team).filter((t) => !same(t, me()))
  ui.draft.to ??= d.settings.team.find((t) => !same(t, me()))
  const typed = (ui.draft.to ?? '').trim().replace(/^@/, '')
  const picked = people.find((t) => same(t, typed))
  const shown = (picked || !typed ? people : people.filter((t) => t.toLowerCase().includes(typed.toLowerCase()))).slice(0, 6)
  const set = (k, v) => () => { ui.draft[k] = v; draw() }
  const send = async () => {
    const pr = mine.find((i) => i.key === ui.draft.pr)
    if (await act('send', { repo: pr.repo, number: pr.number, reviewer: picked ?? typed, focus: ui.draft.focus ?? '' })) { ui.draft.focus = ''; go('one', pr.key) }
  }
  return h('main', { class: 'page', 'data-id': 'send' },
    h('div', { class: 'field', style: 'margin-top:4px' }, h('div', { class: 'label' }, 'Pull request'),
      mine.length ? h('div', { class: 'pick' }, mine.map((i) => h('button', { type: 'button', 'aria-pressed': String(i.key === ui.draft.pr), onclick: set('pr', i.key) }, h('b', {}, i.title), h('span', { class: 'mono soft' }, i.key), !same(i.author, me()) && h('span', { class: 'soft opened' }, `Opened by ${i.author}. Your agent will push its fixes there.`))))
        : nothingToSend(d),
      ui.view === 'real' && linkBox(mine.length > 0)),
    h('div', { class: 'field' }, h('label', { for: 'to' }, 'Send to'),
      h('div', { class: 'ask handle' }, h('span', { class: 'soft', 'aria-hidden': 'true' }, '@'),
        h('input', { id: 'to', placeholder: 'GitHub username', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', maxlength: 100, oninput: (e) => { ui.draft.to = e.target.value; draw() } })),
      shown.length > 0 && h('div', { class: 'chips' }, shown.map((t) => h('button', { type: 'button', 'data-id': t, 'aria-pressed': String(same(t, typed)), onclick: () => { ui.draft.to = t; document.getElementById('to').value = t; draw() } }, h('span', { class: 'who' }, initials(t)), t))),
      ui.view === 'real' && h('p', { class: 'hint' }, 'They are asked for a review on GitHub. With PR Party, their agent starts once they accept you. Their answers can start yours.')),
    h('div', { class: 'field' }, h('label', { for: 'focus' }, 'Pay extra attention to'),
      h('textarea', { id: 'focus', rows: 3, maxlength: 600, placeholder: 'For example: a customer must never be charged twice', oninput: (e) => { ui.draft.focus = e.target.value } })),
    h('div', { class: 'field' }, button(ui.busy === 'send' ? 'Sending…' : `Send${typed ? ` to ${picked ?? typed}` : ''}`, send, 'go', { disabled: !mine.length || !typed || ui.busy === 'send' })))
}

const newsPage = (d) => h('main', { class: 'page', 'data-id': 'news' }, d.notices.length
  ? [d.notices.map((n) => h('button', { class: `note ${n.tone}`, type: 'button', onclick: () => go('one', n.key) }, h('i'), h('b', {}, cap(n.title)), h('span', { class: 'soft' }, ago(n.at)), h('p', {}, cap(n.body)))), h('div', { class: 'field' }, button('Clear all', () => act('clear-notices'), 'small'))]
  : h('div', { class: 'empty' }, h('h2', {}, 'No news yet'), h('p', {}, 'You will see here when an agent starts, finishes, or needs you.')))

// --- the way to GitHub: `gh`, or an MCP server whose tools are matched to what PR Party does
async function openAccess() {
  ui.access = null
  go('access')
  const a = await act('access', {}, true)
  if (!a) return
  ui.access = { ...a, wanted: a.host }
  if (a.server || !a.servers.length) return look(a.server)
  // Nothing chosen yet: find the server with the GitHub tools, and leave only the confirming to the person.
  const page = ui.access
  page.scanning = true
  draw()
  const scans = await act('access-scan', {}, true)
  if (ui.access !== page) return
  page.scanning = false
  page.scans = scans
  if (scans) page.servers = scans.map(({ name, from }) => ({ name, from }))
  const best = scans?.[0]
  if (best && fit(best) && !page.touched) { page.auto = best.name; await look(best.name) }
  draw()
}
const fit = (s) => !s.problem && !s.rows.some((r) => r.required && r.problem)
function verdict(x) {
  const s = ui.access.scans?.find((y) => y.name === x.name)
  if (!s) return x.from === 'company' ? 'MCP server from your company\u2019s Claude Code settings' : 'MCP server from your Claude Code settings'
  if (s.problem) return s.problem
  const gone = s.rows.filter((r) => r.required && r.problem).map((r) => r.title.toLowerCase())
  if (!gone.length) return 'Has the GitHub tools PR Party needs'
  return gone.length === s.rows.filter((r) => r.required).length ? 'Has no GitHub tools' : `Cannot: ${gone.join(', ')}`
}
async function look(server, picks) {
  Object.assign(ui.access, { pick: server, looking: Boolean(server), found: picks ? ui.access.found : null, problem: null })
  draw()
  if (!server) return
  const known = !picks && ui.access.scans?.find((s) => s.name === server)
  if (known) { Object.assign(ui.access, { looking: false, found: known.problem ? null : known, problem: known.problem }); return draw() }
  const ask = {}
  ui.access.ask = ask
  let found = null
  let problem = null
  try { found = await orca.plugin.request('access-tools', picks ? { server, picks } : { server }, { timeoutMs: 60000 }) } catch (e) { problem = e.message }
  if (ui.access?.ask !== ask) return // another one was chosen meanwhile
  Object.assign(ui.access, { looking: false, found, problem })
  draw()
}
function accessPage() {
  const a = ui.access
  if (!a) return h('main', { class: 'page', 'data-id': 'access' }, h('p', { class: 'soft' }, 'Reading your settings…'))
  const f = a.found
  const gaps = f ? f.rows.filter((r) => r.required && r.problem) : []
  const choice = (name, title, sub) => h('button', { type: 'button', 'aria-pressed': String(a.pick === name), onclick: () => { a.touched = true; void look(name) } }, h('b', {}, title, a.server === name && h('span', { class: 'tag fixed' }, ' In use')), h('span', { class: 'soft' }, sub))
  const use = async () => { if (await act('access-use', { server: a.pick, picks: f?.picks ?? {}, host: a.wanted })) { toast({ tone: 'done', title: a.pick ? `Connected through ${a.pick}` : `Connected to ${a.wanted}` }); go('list') } }
  return h('main', { class: 'page', 'data-id': 'access' },
    a.scanning && h('p', { class: 'finding-it' }, ring(null), `Looking for GitHub tools in your ${plural(a.servers.length, 'MCP server')}\u2026`),
    a.scans && h('p', { class: 'finding-it' }, a.scans.some(fit) ? (a.auto ? `Found it: \u201c${a.auto}\u201d has the GitHub tools.` : 'These are your MCP servers, best match first.') : 'None of your MCP servers has all the GitHub tools PR Party needs.'),
    h('div', { class: 'pick' }, ((servers, gh) => (a.scans?.some(fit) ? [...servers, gh] : [gh, ...servers]))(a.servers.map((x) => choice(x.name, x.name, verdict(x))), choice('', 'gh', 'The GitHub program, with your own login'))),
    !a.pick && h('div', { class: 'field', 'data-id': 'host' }, h('label', { for: 'host' }, 'GitHub host'),
      h('div', { class: 'ask handle' }, h('input', { id: 'host', placeholder: 'github.com', autocomplete: 'off', spellcheck: 'false', maxlength: 200, value: a.host, oninput: (e) => { a.wanted = e.target.value.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, ''); draw() } })),
      a.hosts.length > 1 && h('div', { class: 'chips plain' }, a.hosts.map((x) => h('button', { type: 'button', 'data-id': x, 'aria-pressed': String(x === a.wanted), onclick: () => { a.wanted = x; document.getElementById('host').value = x; draw() } }, x))),
      h('p', { class: 'hint' }, 'Where your pull requests are. Companies often have their own, such as github.example.com.')),
    a.servers.length === 0 && h('p', { class: 'hint-line soft' }, 'No MCP servers in your Claude Code settings.'),
    a.looking && !f && h('p', { class: 'say' }, `Asking ${a.pick} for its tools…`),
    a.problem && h('div', { class: 'trouble flush' }, h('b', {}, 'This server cannot be used yet'), a.problem),
    a.pick !== a.server || f || (!a.pick && a.wanted !== a.host) ? h('div', { class: 'field' }, button(ui.busy === 'access-use' ? 'Checking…' : `Use ${a.pick || a.wanted || 'gh'}`, use, 'go', { disabled: Boolean(a.pick && (!f || a.looking || gaps.length)) || ui.busy === 'access-use' })) : null,
    f && h('p', { class: 'hint-line soft' }, 'Choose a server only if you may use it from programs other than Claude Code. With a server, gh is not used at all. Git still fetches and pushes with your own login.'),
    f && h('section', { class: 'part' }, h('h3', {}, 'What PR Party needs', h('span', { class: 'soft' }, gaps.length ? `${gaps.length} missing` : 'all there')),
      h('ul', { class: 'needs' }, f.rows.map((r) => h('li', { 'data-id': r.action, class: r.problem ? (r.required ? 'gap' : 'part-gap') : '' },
        icon(r.problem ? 'ring' : 'check', 16), h('b', {}, r.title),
        h('select', { 'aria-label': `Tool to use for: ${r.title}`, onchange: (e) => look(a.pick, { ...f.picks, [r.action]: e.target.value }) },
          !r.tool && h('option', { value: '', selected: true }, 'Choose a tool'), f.tools.map((t) => h('option', { value: t, selected: t === r.tool }, t))),
        r.problem && h('p', {}, r.problem), r.note && h('p', {}, r.note))))))
}

const syncedText = (d) => ui.syncing === 'on' ? (d.progress ? `Reading ${d.progress.done + 1} of ${d.progress.total}` : 'Asking GitHub…') : d.trouble ? 'Could not sync' : !d.checkedAt ? 'Not synced yet' : ago(d.checkedAt) === 'now' ? 'Synced just now' : `Synced ${ago(d.checkedAt)} ago`
async function sync() {
  if (ui.syncing === 'on') return
  ui.syncing = 'on'
  ui.people = {}
  draw()
  // Long enough to be seen, even when GitHub answers at once.
  await Promise.all([act('check'), new Promise((r) => setTimeout(r, 600))])
  ui.syncing = ui.data?.trouble ? null : 'ok'
  draw()
  setTimeout(() => { if (ui.syncing === 'ok') { ui.syncing = null; draw() } }, 1600)
}
// A circle that turns until the number of pull requests is known, then fills as they are read.
function ring(p) {
  const circle = (cls, extra) => h('path', { d: 'M12 4a8 8 0 1 1 0 16 8 8 0 0 1 0-16', class: cls, pathLength: 100, ...extra })
  const part = p ? Math.max(6, Math.round((100 * p.done) / p.total)) : 28
  return h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', stroke: 'currentColor', 'stroke-width': 3, class: `ring${p ? '' : ' turning'}`, 'aria-hidden': 'true' }, circle('rail'), circle('arc', { 'stroke-linecap': 'round', 'stroke-dasharray': `${part} 100` }))
}

function draw() {
  const d = ui.data
  const app = document.getElementById('app')
  try { sessionStorage.setItem('ui', JSON.stringify({ view: ui.view, page: ui.page === 'access' ? 'list' : ui.page, key: ui.key, draft: ui.draft, seen: ui.seen })) } catch { /* private storage off */ }
  if (!d) return
  const top = ui.page === 'list'
  const fresh = d.notices.some((n) => n.at > ui.seen)
  const title = { send: 'Send a pull request', news: 'What happened', access: 'GitHub access' }[ui.page]
  const next = h('div', { id: 'app' },
    h('header', { class: 'bar' },
      !top && h('button', { class: 'icon back', type: 'button', 'aria-label': 'Back', onclick: () => go('list') }, icon('back', 18)),
      h('div', { class: 'where' }, ui.page === 'one' ? h('span', { class: 'mono' }, ui.key) : h('h1', {}, title ?? 'PR Party'), h('span', { class: 'synced' }, syncedText(d))),
      h('button', { class: `refresh ${ui.syncing || ''}`, type: 'button', title: 'Read everything from GitHub again', 'aria-busy': String(ui.syncing === 'on'), disabled: ui.syncing === 'on', onclick: sync },
        ui.syncing === 'on' ? ring(d.progress) : icon(ui.syncing === 'ok' ? 'check' : 'refresh', 14), h('span', {}, { on: 'Syncing', ok: 'Synced' }[ui.syncing] ?? 'Refresh')),
      ui.page === 'one' && ui.view === 'real' && h('button', { class: 'icon', type: 'button', 'aria-label': 'Open on GitHub', title: 'Open on GitHub', onclick: () => { const i = d.items.find((x) => x.key === ui.key); if (i) orca.shell?.openExternal(i.url) } }, icon('out')),
      top && h('button', { class: 'icon', type: 'button', 'aria-label': fresh ? 'What happened, new' : 'What happened', title: 'What happened', onclick: () => { ui.seen = Date.now(); go('news') } }, icon('bell'), fresh && h('span', { class: 'dot' })),
      top && !isMate() && h('button', { class: 'icon', type: 'button', 'aria-label': 'Send a pull request', title: 'Send a pull request', onclick: () => go('send') }, icon('send'))),
    d.demo && h('div', { class: 'demo' }, h('span', {}, 'Trial'), h('div', { class: 'seg' }, [['you', 'You'], ['dana', 'Dana'], ['omer', 'Omer'], ['real', 'GitHub']].map(([v, label]) => h('button', { type: 'button', 'aria-pressed': String(ui.view === v), onclick: () => view(v) }, label)))),
    d.trouble && ui.page !== 'access' && h('div', { class: 'trouble', role: 'alert' }, h('b', {}, 'GitHub could not be read'), d.trouble, ui.view === 'real' && h('button', { class: 'btn small', type: 'button', onclick: openAccess }, 'GitHub access')),
    { list: listPage, one: onePage, send: sendPage, news: newsPage, access: accessPage }[ui.page](d))
  morph(app, next)
  const focus = document.getElementById('focus')
  if (focus && focus.value === '' && ui.draft.focus) focus.value = ui.draft.focus
  const to = document.getElementById('to')
  if (to && to !== document.activeElement && to.value !== (ui.draft.to ?? '')) to.value = ui.draft.to ?? ''
}

// --- talking to the worker
function go(page, key = null) { ui.page = page; ui.key = key; ui.edit = null; draw(); scrollTo(0, 0) }
function view(v) { document.getElementById('toasts').replaceChildren(); ui.view = v; ui.page = 'list'; ui.data = null; ui.draft.to = ui.draft.pr = undefined; return refresh() }
async function act(name, input = {}, wantValue = false) {
  ui.busy = name
  draw()
  try {
    const out = await orca.plugin.request(name, { view: ui.view, ...input }, { timeoutMs: 60000 })
    return wantValue ? out : true
  } catch (e) {
    toast({ tone: 'trouble', title: 'That did not work', body: e.message })
    return wantValue ? null : false
  } finally {
    ui.busy = false
    await refresh()
  }
}
let asking = null
let again = false
function refresh() {
  if (asking) { again = true; return asking }
  const v = ui.view ?? 'you' // the trial first, when there is one
  return (asking = orca.plugin.request('state', { view: v }).then((d) => {
    ui.view ??= v
    if (v !== ui.view) return
    if (v !== 'real' && !d.demo) { ui.view = 'real'; ui.page = 'list'; again = true; return }
    ui.data = d
    draw()
  }).catch((e) => toast({ tone: 'trouble', title: 'PR Party is not answering', body: e.message })).finally(() => {
    asking = null
    if (again || (ui.view && v !== ui.view)) { again = false; return refresh() }
  }))
}
function toast(n) {
  const box = document.getElementById('toasts')
  const leave = () => { el.classList.add('leaving'); setTimeout(() => el.remove(), 260) }
  const el = h('button', { class: `toast ${n.tone}`, type: 'button', onclick: () => { leave(); if (n.key) go('one', n.key) } }, h('i'), h('b', {}, cap(n.title)), n.body && h('p', {}, cap(n.body)),
    n.tone === 'done' && /^Ready to merge/.test(n.title) && h('span', { class: 'confetti', 'aria-hidden': 'true' }, Array.from({ length: 14 }, () => h('s'))))
  while (box.children.length > 0) box.firstChild.remove()
  box.append(el)
  setTimeout(leave, n.tone === 'trouble' || n.tone === 'you' ? 9000 : 5000)
}
orca.plugin.on('changed', refresh)
orca.plugin.on('notice', ({ view: v, notice }) => { if (v === ui.view) toast(notice) })
setInterval(draw, 30000)
refresh()
