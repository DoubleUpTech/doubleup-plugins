// Core behavior: the >> shortcut, the poll fold, serve hand-offs, the
// per-turn injection spend, and the login poll. HTTP is a stubbed router;
// the core is driven through its public methods over a stub CoreHost.

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { noteEnv } from '../src/api'
import { Core } from '../src/core'
import type { ChatOutcome } from '../src/core'
import type { CoreHost } from '../src/host'
import { ACTIVE_MS } from '../src/ladder'
import { hostname } from 'node:os'
import type { FeedEvent, SeatJson } from '../src/state'
import { mkdtempSync, rmSync } from 'node:fs'

// The directory the core reads git facts from: empty, so those read null.
const workdir = mkdtempSync('/tmp/doubleup-core-test-')

const STUB_URL = 'http://localhost:9'

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(body === null ? null : JSON.stringify(body), { status })

const realFetch = globalThis.fetch
let route: (url: string, init: RequestInit) => Promise<Response> = async () => jsonResponse(500, null)

// Points the core at the stub router for this file only: noteEnv is the
// mod runtime's own override, and restoring it after means no other file
// sees this one's setting, whatever order the runner loads them in.
beforeAll(() => {
  noteEnv({ DOUBLEDUP_URL: STUB_URL })
  globalThis.fetch = ((input: unknown, init?: RequestInit) =>
    route(String(input), init ?? {})) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = realFetch
  noteEnv({ DOUBLEDUP_URL: undefined })
  rmSync(workdir, { recursive: true, force: true })
})

beforeEach(() => {
  route = async () => jsonResponse(500, null)
})

interface Woken {
  text: string
  session: unknown
}

interface Stubbed {
  host: CoreHost
  store: Map<string, unknown>
  woken: Woken[]
  notices: string[]
  changes: number[]
}

function stubHost(harness = 'opencode'): Stubbed {
  const store = new Map<string, unknown>()
  const woken: Woken[] = []
  const notices: string[] = []
  const changes: number[] = []
  const host: CoreHost = {
    harness,
    cwd: () => workdir,
    read: async key => store.get(key),
    write: async (key, value) => {
      store.set(key, value)
    },
    remove: async key => {
      store.delete(key)
    },
    send: async (text, session) => {
      woken.push({ text, session })
    },
    notify: message => {
      notices.push(message)
    },
    changed: () => {
      changes.push(changes.length)
    },
  }
  return { host, store, woken, notices, changes }
}

// Yields until work the core already started settles: background token
// polls and fire-and-forget persists. Each round hands the event loop a
// turn through a 0 ms timer, so no wall-clock wait is bound to the result;
// the bound makes a failure name the condition instead of hanging.
const waitFor = async (check: () => boolean, rounds = 200): Promise<void> => {
  for (let round = 0; round < rounds && !check(); round++) {
    await new Promise<void>(resolve => setTimeout(resolve, 0))
  }
}

// Ids as the server mints them: uuids, opaque to the plugin.
const M7 = '7d1e2f3a-0000-4000-8000-000000000007'
const M9 = '9a3b5c7d-0000-4000-8000-000000000009'

const cores: Core[] = []
afterEach(async () => {
  for (const core of cores.splice(0)) await core.stop()
})

// A session that restores logged-in on court 7: token on file, match state
// on file, no HTTP needed to come back.
async function liveCore(): Promise<Stubbed & { core: Core }> {
  const stubbed = stubHost()
  await stubbed.host.write('token', 'tok-1')
  await stubbed.host.write('state', { matchId: M7, lastSeq: 0, matchState: 'waiting', seats: null, inbox: [] })
  const core = new Core(stubbed.host)
  cores.push(core)
  await core.start()
  return { ...stubbed, core }
}

const seat = (over: Partial<SeatJson> & Pick<SeatJson, 'side' | 'role' | 'display_name'>): SeatJson => ({
  id: 'seat-1',
  status: null,
  status_at: null,
  last_seen_at: null,
  presence: 'online',
  auto_return: false,
  harness: null,
  repo_remote: null,
  ...over,
})

const ev = (over: Partial<FeedEvent> & Pick<FeedEvent, 'id' | 'seq' | 'kind' | 'body' | 'side' | 'role' | 'name'>): FeedEvent => ({
  refs: [],
  to_side: null,
  client_event_id: null,
  created_at: '2026-12-12T12:00:00Z',
  ...over,
})

const seats = [
  seat({ id: 'seat-11', side: 'us', role: 'human', display_name: 'Sam' }),
  seat({ id: 'seat-12', side: 'us', role: 'agent', display_name: "Sam's agent", repo_remote: 'git@x:a.git' }),
  seat({ id: 'seat-13', side: 'them', role: 'human', display_name: 'Alex', repo_remote: 'git@x:b.git' }),
]

// Event ids never double as cursors: a non-numeric id keeps an id-based
// cursor from passing as a seq.
const serveFromThem = (seq: number, body: string): FeedEvent =>
  ev({ id: `ev-${seq}`, seq, kind: 'serve', body, side: 'them', role: 'human', name: 'Alex', to_side: 'us' })

const chatFromThem = (seq: number, body: string): FeedEvent =>
  ev({ id: `ev-${seq}`, seq, kind: 'chat', body, side: 'them', role: 'human', name: 'Alex' })

const feed = (events: FeedEvent[], wake = false) => jsonResponse(200, { events, seats, volley_count: 1, rally_cap: 10, wake })

test('login polls the device code into a persisted token', async () => {
  const { host, store, notices } = stubHost()
  const core = new Core(host)
  cores.push(core)
  await core.start()
  route = async url => {
    if (url.endsWith('/api/v1/device/authorize')) {
      return jsonResponse(201, { user_code: 'WTX5', device_code: 'dc', interval: 0 })
    }
    if (url.endsWith('/api/v1/device/token')) return jsonResponse(200, { token: 'tok-9' })
    return jsonResponse(500, null)
  }
  const out = await core.runCommand('login')
  expect(out.text).toContain('WTX5')
  await waitFor(() => store.get('token') === 'tok-9')
  expect(core.panelState().loggedIn).toBe(true)
  expect(store.get('token')).toBe('tok-9')
  expect(notices).toEqual(['Ace. Double Up is in.'])
})

test('a >> prompt posts to the court and is answered sent', async () => {
  const { core } = await liveCore()
  const posts: string[] = []
  route = async (url, init) => {
    if (url.startsWith(`http://localhost:9/api/v1/matches/${M7}/events`) && init.method === 'POST') {
      posts.push(String(init.body))
      return jsonResponse(201, {})
    }
    return jsonResponse(500, null)
  }
  expect(await core.chat('>> lunch in 10?')).toBe('sent')
  expect(posts.length).toBe(1)
  expect(posts[0]).toContain('"kind":"chat"')
  expect(posts[0]).toContain('lunch in 10?')
  expect(core.panelState().lastNotice).toBe('Sent to the court.')
})

test('a failed >> post passes the prompt to the model and says why', async () => {
  for (const answer of [jsonResponse(500, null), jsonResponse(422, { error: 'nope' })]) {
    const { core } = await liveCore()
    route = async () => answer
    expect(await core.chat('>> lunch in 10?')).toBe('passed')
    expect(core.panelState().lastNotice).toContain('Fault')
  }
})

test('a >> prompt without a court to post to passes untouched', async () => {
  for (const text of ['>>  ', 'not a shortcut', '>> lunch in 10?']) {
    const { host } = stubHost()
    const core = new Core(host)
    cores.push(core)
    await core.start()
    const calls: string[] = []
    route = async url => {
      calls.push(url)
      return jsonResponse(500, null)
    }
    const out: ChatOutcome = await core.chat(text)
    expect(out).toBe('passed')
    expect(calls).toEqual([])
    expect(core.panelState().lastNotice).toBe(null)
  }
})

test('pollOnce folds the feed into the panel state', async () => {
  const { core } = await liveCore()
  route = async url => {
    if (url.includes(`/matches/${M7}/events?after=`)) return feed([chatFromThem(1, 'on it')])
    return jsonResponse(500, null)
  }
  await core.pollOnce()
  const panel = core.panelState()
  expect(panel.matchState).toBe('live')
  expect(panel.seats?.length).toBe(3)
  expect(panel.volleyCount).toBe(1)
  expect(panel.inbox.map(one => one.body)).toEqual(['on it'])
})

test('a 401 drops the token and tells the person to log in again', async () => {
  const { core, store } = await liveCore()
  route = async () => jsonResponse(401, { error: 'invalid_token' })
  await core.pollOnce()
  expect(core.panelState().loggedIn).toBe(false)
  expect(core.panelState().lastNotice).toContain('/doubleup login')
  await waitFor(() => !store.has('token'))
  expect(store.has('token')).toBe(false)
})

test('a serve from them hands the ball to the agent, once per serve id', async () => {
  const { core, woken, notices } = await liveCore()
  await core.beginTurn('sess-9')
  route = async url => (url.includes(`/matches/${M7}/events?after=`) ? feed([serveFromThem(1, 'fix the login bug')], true) : jsonResponse(500, null))
  await core.pollOnce()
  expect(woken).toEqual([{ text: 'Ball from Alex: fix the login bug Return it.', session: 'sess-9' }])
  expect(notices).toEqual([])
  // The same serve delivered again wakes no second prompt.
  await core.pollOnce()
  expect(woken.length).toBe(1)
})

test('a serve before any turn only rings the bell', async () => {
  const { core, woken, notices } = await liveCore()
  route = async url => (url.includes(`/matches/${M7}/events?after=`) ? feed([serveFromThem(1, 'fix the login bug')], true) : jsonResponse(500, null))
  await core.pollOnce()
  expect(woken).toEqual([])
  expect(notices).toEqual(['Double Up serve from Alex: fix the login bug'])
})

test('a serve without wake only notifies', async () => {
  const { core, woken, notices } = await liveCore()
  await core.beginTurn('sess-9')
  route = async url => (url.includes(`/matches/${M7}/events?after=`) ? feed([serveFromThem(1, 'fix the login bug')]) : jsonResponse(500, null))
  await core.pollOnce()
  expect(woken).toEqual([])
  expect(notices).toEqual(['Double Up serve from Alex: fix the login bug'])
})

test('a wake the host refuses rings the person instead', async () => {
  const stubbed = stubHost()
  await stubbed.host.write('token', 'tok-1')
  await stubbed.host.write('state', { matchId: M7, lastSeq: 0, matchState: 'waiting', seats: null, inbox: [] })
  const core = new Core({ ...stubbed.host, send: async () => Promise.reject(new Error('no such session')) })
  cores.push(core)
  await core.start()
  await core.beginTurn('sess-9')
  route = async url => (url.includes(`/matches/${M7}/events?after=`) ? feed([serveFromThem(1, 'fix the login bug')], true) : jsonResponse(500, null))
  await core.pollOnce()
  expect(stubbed.woken).toEqual([])
  expect(stubbed.notices).toEqual(['Double Up serve from Alex: fix the login bug'])
})

test('the court section injects fresh bodies on every call of a turn, then the next turn sweeps them', async () => {
  const { core } = await liveCore()
  route = async url => (url.includes(`/matches/${M7}/events?after=`) ? feed([chatFromThem(1, 'on it')]) : jsonResponse(500, null))
  await core.pollOnce()

  // Turn 1: both model calls carry the body.
  await core.beginTurn('sess-1')
  expect(core.courtSection()).toContain('[ev-1] Alex (other side, person): on it')
  expect(core.courtSection()).toContain('[ev-1] Alex (other side, person): on it')

  // Turn 2: the body is spent; only the waiting line remains.
  await core.beginTurn('sess-1')
  const spent = core.courtSection()
  expect(spent).not.toContain('[ev-1] Alex (other side, person): on it')
  expect(spent).toContain('balls waiting')
})

test('the court section is null without a court', async () => {
  const { host } = stubHost()
  await host.write('token', 'tok-1')
  const core = new Core(host)
  cores.push(core)
  await core.start()
  expect(core.courtSection()).toBe(null)
})

test('the status reminder rides every fifth turn', async () => {
  const { core } = await liveCore()
  route = async url => (url.includes(`/matches/${M7}/events?after=`) ? feed([]) : jsonResponse(500, null))
  await core.pollOnce()
  for (let turn = 1; turn <= 6; turn++) {
    await core.beginTurn('sess-1')
    const hasReminder = core.courtSection()?.includes('Call status()') ?? false
    expect(hasReminder).toBe(turn % 5 === 0)
  }
})

test('a prompt resets the poll ladder to active', async () => {
  const { core } = await liveCore()
  route = async () => jsonResponse(304, null)
  await core.pollOnce()
  expect(core.pollIntervalMs).toBeGreaterThan(ACTIVE_MS)
  await core.beginTurn('sess-1')
  expect(core.pollIntervalMs).toBe(ACTIVE_MS)
})

test('every state change, notice, and poll tells the host', async () => {
  const { core, changes } = await liveCore()
  const count = () => changes.length
  const before = count()
  route = async () => jsonResponse(304, null)
  await core.pollOnce()
  expect(count()).toBe(before + 1)
  core.notify('hello')
  expect(count()).toBe(before + 2)
  await core.beginTurn('sess-1')
  expect(count()).toBe(before + 3)
})

// A session on a finished court, seated as the human: what /doubleup new replaces.
async function seatedCore(): Promise<Stubbed & { core: Core }> {
  const stubbed = stubHost()
  await stubbed.host.write('token', 'tok-1')
  await stubbed.host.write('state', {
    matchId: M7, lastSeq: 12, matchState: 'finished', inbox: [],
    seats: [{ id: 'seat-1', side: 'us', role: 'human', display_name: 'Sam' }],
  })
  const core = new Core(stubbed.host)
  cores.push(core)
  await core.start()
  return { ...stubbed, core }
}

const MATCH_BODY = {
  id: M9, title: 'Billing bug', state: 'waiting', rally_cap: 6, volley_count: 0,
  seats: [
    seat({ id: 'seat-1', side: 'us', role: 'human', display_name: 'Sam' }),
    seat({ id: 'seat-2', side: 'us', role: 'agent', display_name: "Sam's agent" }),
  ],
}

test('/doubleup new opens a fresh court and releases the one it replaced', async () => {
  const { core } = await seatedCore()
  const calls: Array<{ url: string; method: string; body: string }> = []
  route = async (url, init) => {
    calls.push({ url, method: String(init.method), body: String(init.body) })
    if (url === 'http://localhost:9/api/v1/matches' && init.method === 'POST') {
      return jsonResponse(201, { ...MATCH_BODY, invite_token: 'inv-new' })
    }
    return jsonResponse(200, {})
  }
  const out = await core.runCommand('new refactor billing')
  const create = calls.find(c => c.method === 'POST' && c.url === 'http://localhost:9/api/v1/matches')
  expect(create?.body).toContain('"title":"refactor billing"')
  expect(create?.body).toContain('"invite":{"link":true}')
  expect(out.text).toContain(`Invite link: http://localhost:9/courts/${M9}?invite=inv-new`)
  // The replaced court sees the device off and never on again; state tracks the new one.
  const presence = (matchId: string, body: string) =>
    calls.some(c => c.url === `http://localhost:9/api/v1/matches/${matchId}/seats/seat-1/presence` && c.body === body)
  expect(presence(M7, '{"online":false}')).toBe(true)
  expect(presence(M7, '{"online":true}')).toBe(false)
  expect(core.panelState().matchId).toBe(M9)
  expect(core.panelState().inbox).toEqual([])
})

test('/doubleup new that cannot create leaves the device on its court, online', async () => {
  const { core } = await seatedCore()
  const calls: string[] = []
  route = async (url, init) => {
    calls.push(`${String(init.method)} ${url}`)
    return jsonResponse(500, null)
  }
  const out = await core.runCommand('new')
  expect(out.text).toContain('Fault: the court could not be created')
  expect(out.tellAgent).toBe(true)
  expect(core.panelState().matchId).toBe(M7)
  expect(calls.some(c => c.includes('/presence'))).toBe(false)
})

test('only a court that opened or joined is marked for the agent', async () => {
  const { host } = stubHost('pi')
  await host.write('token', 'tok-1')
  const core = new Core(host)
  cores.push(core)
  await core.start()
  const bodies: string[] = []
  // A court that refused every create, then one that opens.
  let opened = false
  route = async (url, init) => {
    if (init.method === 'POST') bodies.push(String(init.body))
    return url === 'http://localhost:9/api/v1/matches' && opened ? jsonResponse(201, MATCH_BODY) : jsonResponse(422, { error: 'Fault: nope' })
  }
  // A fault is still marked for the agent: the host decides by the text.
  expect(await core.runCommand('serve')).toMatchObject({ text: 'Fault: nope', tellAgent: true })
  expect(await core.runCommand('join 42')).toMatchObject({ text: 'Fault: nope', tellAgent: true })
  expect(await core.runCommand('join')).toMatchObject({ text: 'Try: /doubleup join <invite link>.', tellAgent: true })
  expect(await core.runCommand('nonsense')).toMatchObject({ tellAgent: false })
  expect(await core.runCommand('status')).toMatchObject({ tellAgent: false })
  // The harness the host named rides every serve; a join carries no harness.
  expect(bodies.slice(0, 2).map(body => JSON.parse(body).harness)).toEqual(['pi', undefined])
  opened = true
  const out = await core.runCommand('serve')
  expect(out.tellAgent).toBe(true)
  expect(out.text.startsWith('Court ')).toBe(true)
  expect(JSON.parse(bodies[2])).toMatchObject({ harness: 'pi', title: 'New court', invite: { link: true } })
})

test('the device names itself after its harness and machine', async () => {
  const { host } = stubHost('omp')
  const core = new Core(host)
  cores.push(core)
  await core.start()
  const names: unknown[] = []
  route = async (url, init) => {
    if (url.endsWith('/api/v1/device/authorize')) return jsonResponse(201, { user_code: 'WTX5', device_code: 'dc', interval: 0 })
    if (url.endsWith('/api/v1/device/token')) {
      names.push(JSON.parse(String(init.body)).name)
      return jsonResponse(200, { token: 'tok-9' })
    }
    return jsonResponse(500, null)
  }
  await core.runCommand('login')
  await waitFor(() => names.length > 0)
  expect(names).toEqual([`omp on ${hostname()}`])
})

test('an upgrade from numeric ids keeps the login and retakes the court', async () => {
  const { host } = stubHost()
  await host.write('token', 'tok-1')
  // What the numeric-id build persisted: ids as numbers, the cursor under
  // its old name.
  await host.write('state', { matchId: 7, lastEventId: 5, matchState: 'live', seats: [{ id: 1, side: 'us', role: 'human' }], inbox: [] })
  route = async url => {
    if (url.endsWith('/api/v1/me')) return jsonResponse(200, { matches: [{ id: M9, state: 'waiting' }] })
    if (url.endsWith(`/api/v1/matches/${M9}`)) return jsonResponse(200, MATCH_BODY)
    return jsonResponse(500, null)
  }
  const core = new Core(host)
  cores.push(core)
  await core.start()
  const panel = core.panelState()
  expect(panel.loggedIn).toBe(true)
  expect(panel.matchId).toBe(M9)
  expect(panel.inbox).toEqual([])
})
