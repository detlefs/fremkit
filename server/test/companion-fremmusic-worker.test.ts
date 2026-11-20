import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error plain JS module outside server/, no declarations
import { createFremmusic } from '../../companion/fremmusic.js'
// @ts-expect-error plain JS module
import { FREMKIT_EXCLUDES } from '../../companion/lib/devhosts.js'

// companion/fremmusic.js against a fake chrome.*, and how worker.js wires it.

const ROOT = join(import.meta.dirname, '..', '..', 'companion')
const source = (path: string) => readFileSync(join(ROOT, path), 'utf8')

const MUSIC = 'https://music.example.com/'
const RADIO = 'https://radio.example.org/'
const HOST_ORIGINS = ['http://music.example.com/*', 'https://music.example.com/*']

type Tab = { id: number; url: string; title?: string; windowId: number; incognito?: boolean }

/** A chrome.* just wide enough for fremmusic.js. */
function fakeChrome({
  on = undefined as boolean | undefined,
  hosts = [{ pattern: 'music.example.com', owned: true }] as Array<{ pattern: string; owned: boolean }>,
  granted = HOST_ORIGINS,
  open = [{ id: 7, url: MUSIC, windowId: 1 }] as Tab[],
  media = true,
} = {}) {
  const store = {
    local: { fremmusic: { ...(on === undefined ? {} : { on }), hosts } } as Record<string, any>,
    session: {} as Record<string, any>,
  }
  const area = (data: Record<string, unknown>) => ({
    get: async (keys: string | string[]) => Object.fromEntries([keys].flat().filter((k) => k in data).map((k) => [k, structuredClone(data[k])])),
    set: async (patch: Record<string, unknown>) => void Object.assign(data, structuredClone(patch)),
  })
  const event = () => ({ addListener: vi.fn(), removeListener: vi.fn() })
  let registered: Array<{ id: string; [k: string]: any }> = []
  const grants = { origins: [...granted] }
  const tabs = new Map(open.map((t) => [t.id, t]))
  const api: Record<string, any> = {
    runtime: { id: 'ext', onInstalled: event() },
    storage: { local: area(store.local), session: area(store.session) },
    permissions: {
      contains: async ({ origins = [] }: { origins?: string[] }) => origins.every((o) => grants.origins.includes(o)),
      onAdded: event(),
      onRemoved: event(),
    },
    scripting: {
      getRegisteredContentScripts: async ({ ids }: { ids: string[] }) => registered.filter((s) => ids.includes(s.id)),
      unregisterContentScripts: vi.fn(async ({ ids }: { ids: string[] }) => void (registered = registered.filter((s) => !ids.includes(s.id)))),
      registerContentScripts: vi.fn(async (list: Array<{ id: string }>) => void registered.push(...list)),
      executeScript: vi.fn(async (opts: { func?: unknown }) => (opts.func ? [{ frameId: 0, documentId: 'DOC1', result: media }] : [{ frameId: 0, documentId: 'DOC1' }])),
    },
    tabs: {
      query: async () => [...tabs.values()],
      get: async (id: number) => {
        const t = tabs.get(id)
        if (!t) throw new Error('No tab')
        return t
      },
      update: vi.fn(async () => undefined),
      sendMessage: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
    },
    windows: { update: vi.fn(async () => undefined) },
  }
  return { api, store, grants, tabs, registered: () => registered }
}

const sender = (over: Record<string, unknown> = {}, tab: Partial<Tab> = {}) => ({
  id: 'ext',
  frameId: 0,
  documentId: 'DOC1',
  url: MUSIC,
  tab: { id: 7, url: MUSIC, windowId: 1, incognito: false, ...tab },
  ...over,
})

const report = (over: Record<string, unknown> = {}) => ({
  target: 'worker',
  type: 'music.event',
  kind: 'media',
  title: 'Song',
  artist: 'Artist',
  album: 'Album',
  artwork: 'https://img.example.com/a.jpg',
  playing: true,
  position: 10,
  duration: 200,
  rate: 1,
  readAt: 5_000,
  actions: ['play', 'pause', 'next'],
  ...over,
})

async function makeFremmusic(opts?: Parameters<typeof fakeChrome>[0], { fremplay = null as number | null } = {}) {
  const chrome = fakeChrome(opts)
  const sent: Array<{ type: string; [k: string]: any }> = []
  const wantSocket = vi.fn()
  let clock = 100_000
  let shared = fremplay
  const timers: Array<{ at: number; fn: () => void }> = []
  const music = createFremmusic({
    send: (m: { type: string }) => (sent.push(m), true),
    wantSocket,
    api: chrome.api,
    now: () => clock,
    setTimer: (fn: () => void, ms: number) => void timers.push({ at: clock + ms, fn }),
    every: () => 1,
    stopEvery: () => undefined,
    fremplayTabId: () => shared,
  })
  // Let the boot finish (a command for no tab waits for it and does nothing).
  await music.onServer({ type: 'none' })
  const advance = async (ms: number) => {
    clock += ms
    for (const t of timers.splice(0)) {
      if (t.at <= clock) t.fn()
      else timers.push(t)
    }
    await new Promise((r) => setTimeout(r, 0))
  }
  const states = () => sent.filter((m) => m.type === 'music.state')
  const greet = () => music.onReady({ type: 'ready', protocol: 2, modules: { fremplay: true, fremmusic: true } })
  const share = (tabId: number | null) => void (shared = tabId)
  const flush = () => new Promise((r) => setTimeout(r, 0))
  return { music, ...chrome, sent, states, wantSocket, advance, greet, share, flush }
}

describe('companion/fremmusic.js', () => {
  it('registers nothing and announces no module while off', async () => {
    const f = await makeFremmusic({ on: false })
    expect(f.music.modules()).toEqual([])
    expect(f.api.scripting.registerContentScripts).not.toHaveBeenCalled()
    expect(f.registered()).toEqual([])
    f.greet()
    await f.music.onPageEvent(report(), sender())
    expect(f.states().filter((m) => m.track !== null)).toEqual([])
  })

  it('is on when the switch was never set, and registers both scripts on the granted origins of the listed hosts', async () => {
    const f = await makeFremmusic()
    expect(f.music.modules()).toEqual(['fremmusic'])
    const scripts = f.registered() as Array<Record<string, unknown>>
    expect(scripts.map((s) => s.id)).toEqual(['fremmusic-relay', 'fremmusic-hook'])
    const [relay, hook] = scripts
    expect(relay).toMatchObject({ js: ['fremmusic/relay.js'], matches: HOST_ORIGINS, excludeMatches: FREMKIT_EXCLUDES, allFrames: true, runAt: 'document_start', persistAcrossSessions: true })
    expect(relay.world).toBeUndefined()
    expect(hook).toMatchObject({ js: ['fremmusic/hook.js'], world: 'MAIN', matches: HOST_ORIGINS, allFrames: true, runAt: 'document_start', persistAcrossSessions: true })
  })

  it('registers only the origins Chrome granted, and nothing for an empty list', async () => {
    const half = await makeFremmusic({ granted: ['https://music.example.com/*'] })
    expect(half.registered()[0].matches).toEqual(['https://music.example.com/*'])
    const none = await makeFremmusic({ hosts: [] })
    expect(none.registered()).toEqual([])
  })

  it('injects the scripts into the open tabs of a listed host when the list changes, never an incognito one', async () => {
    const f = await makeFremmusic({ hosts: [], open: [{ id: 7, url: MUSIC, windowId: 1 }, { id: 8, url: MUSIC, windowId: 2, incognito: true }, { id: 9, url: RADIO, windowId: 1 }] })
    f.store.local.fremmusic = { hosts: [{ pattern: 'music.example.com', owned: true }] }
    await f.music.hostsChanged()
    expect(f.registered().map((s) => s.id)).toEqual(['fremmusic-relay', 'fremmusic-hook'])
    const targets = f.api.scripting.executeScript.mock.calls.map(([o]: [{ target: { tabId: number } }]) => o.target.tabId)
    expect(new Set(targets)).toEqual(new Set([7]))
    // The relay goes in before the hook.
    const files = f.api.scripting.executeScript.mock.calls.map(([o]: [{ files: string[] }]) => o.files[0])
    expect(files).toEqual(['fremmusic/relay.js', 'fremmusic/hook.js'])
  })

  it('unregisters when switched off, and registers again when switched on', async () => {
    const f = await makeFremmusic()
    f.greet()
    await f.music.onPageEvent(report(), sender())
    await f.music.off()
    expect(f.registered()).toEqual([])
    expect(f.music.modules()).toEqual([])
    expect(f.store.local.fremmusic.on).toBe(false)
    expect(f.store.session.fremmusicTabs).toEqual({})
    expect(f.states().at(-1)!.track).toBeNull()
    await f.music.on()
    expect(f.store.local.fremmusic.on).toBe(true)
    expect(f.registered().map((s) => s.id)).toEqual(['fremmusic-relay', 'fremmusic-hook'])
  })

  it('sends the shown track, taken from the sender, once the server said it speaks Fremmusic', async () => {
    const f = await makeFremmusic()
    await f.music.onPageEvent(report({ tabId: 99 }), sender({ frameId: 0 }))
    // No ready yet: nothing goes out.
    expect(f.states()).toEqual([])
    f.greet()
    await f.flush()
    expect(f.states()).toHaveLength(1)
    expect(f.states()[0].track).toEqual({
      tabId: 7,
      startedAt: 100_000,
      host: 'music.example.com',
      title: 'Song',
      artist: 'Artist',
      album: 'Album',
      artwork: 'https://img.example.com/a.jpg',
      playing: true,
      position: 10,
      duration: 200,
      rate: 1,
      readAt: 5_000,
      actions: ['play', 'pause', 'next'],
    })
    expect(f.store.session.fremmusicSupport).toBe(true)
    expect(f.store.session.fremmusicTabs['7']).toMatchObject({ manual: false, incognito: false, startedAt: 100_000 })
  })

  it('sends nothing to a server whose ready does not say Fremmusic', async () => {
    const f = await makeFremmusic()
    f.music.onReady({ type: 'ready', protocol: 2, modules: { fremplay: true, fremdev: true } })
    await f.music.onPageEvent(report(), sender())
    expect(f.states()).toEqual([])
    expect(f.store.session.fremmusicSupport).toBe(false)
  })

  it('ignores an incognito sender, another extension and a tab off the list', async () => {
    const f = await makeFremmusic()
    f.greet()
    await f.music.onPageEvent(report(), sender({}, { incognito: true }))
    await f.music.onPageEvent(report(), sender({ id: 'other' }))
    await f.music.onPageEvent(report(), sender({ url: RADIO }, { id: 9, url: RADIO }))
    expect(f.states().filter((m) => m.track !== null)).toEqual([])
    expect(f.store.session.fremmusicTabs ?? {}).toEqual({})
  })

  it('never chooses the tab Fremplay shares', async () => {
    const f = await makeFremmusic({ open: [{ id: 7, url: MUSIC, windowId: 1 }, { id: 8, url: MUSIC, windowId: 1 }] }, { fremplay: 8 })
    f.greet()
    await f.music.onPageEvent(report({ title: 'Seven' }), sender())
    await f.advance(5_000)
    await f.music.onPageEvent(report({ title: 'Eight' }), sender({}, { id: 8 }))
    expect(f.states().at(-1)!.track).toMatchObject({ tabId: 7, title: 'Seven' })
    // The share ends: the more recent tab shows.
    f.share(null)
    f.music.recheck()
    expect(f.states().at(-1)!.track).toMatchObject({ tabId: 8, title: 'Eight' })
  })

  it('shows the tab that most recently started playing, and the next one when it closes', async () => {
    const f = await makeFremmusic({ open: [{ id: 7, url: MUSIC, windowId: 1 }, { id: 8, url: MUSIC, windowId: 1 }] })
    f.greet()
    await f.music.onPageEvent(report({ title: 'Seven' }), sender())
    await f.advance(5_000)
    await f.music.onPageEvent(report({ title: 'Eight' }), sender({}, { id: 8 }))
    expect(f.states().at(-1)!.track).toMatchObject({ tabId: 8 })
    await f.music.onTabRemoved(8)
    expect(f.states().at(-1)!.track).toMatchObject({ tabId: 7 })
    await f.music.onTabRemoved(7)
    expect(f.states().at(-1)!.track).toBeNull()
  })

  it('does not send the same track twice, and a position-only change at most once a second', async () => {
    const f = await makeFremmusic()
    f.greet()
    await f.music.onPageEvent(report(), sender())
    await f.music.onPageEvent(report(), sender())
    expect(f.states()).toHaveLength(1)
    await f.advance(300)
    await f.music.onPageEvent(report({ position: 10.3, readAt: 5_300 }), sender())
    expect(f.states()).toHaveLength(1)
    // The held position goes out when the second is up.
    await f.advance(700)
    expect(f.states()).toHaveLength(2)
    expect(f.states()[1].track).toMatchObject({ position: 10.3, readAt: 5_300 })
    // Anything else than the position goes at once.
    await f.music.onPageEvent(report({ position: 10.3, readAt: 5_300, playing: false }), sender())
    expect(f.states()).toHaveLength(3)
  })

  it('sends the current track again after a socket closed and the next ready (the server forgot it)', async () => {
    const f = await makeFremmusic()
    f.greet()
    await f.music.onPageEvent(report(), sender())
    expect(f.states()).toHaveLength(1)
    f.music.socketClosed()
    await f.music.onPageEvent(report(), sender())
    expect(f.states()).toHaveLength(1)
    f.greet()
    await f.flush()
    expect(f.states()).toHaveLength(2)
    expect(f.states()[1].track).toMatchObject({ tabId: 7, title: 'Song' })
  })

  it('wants the socket while a followed tab has a track, and lets go when none has', async () => {
    const f = await makeFremmusic()
    expect(f.music.active()).toBe(false)
    await f.music.onPageEvent(report(), sender())
    expect(f.music.active()).toBe(true)
    expect(f.wantSocket).toHaveBeenCalled()
    f.wantSocket.mockClear()
    await f.music.onTabRemoved(7)
    expect(f.music.active()).toBe(false)
    expect(f.wantSocket).toHaveBeenCalled()
  })

  it('sends a tab by hand: relay and hook into its top frame, followed as manual', async () => {
    const f = await makeFremmusic({ hosts: [], open: [{ id: 9, url: RADIO, windowId: 1 }] })
    expect(await f.music.sendTab(9)).toBe('ok')
    const files = f.api.scripting.executeScript.mock.calls
      .filter(([o]: [{ files?: string[] }]) => o.files)
      .map(([o]: [{ files: string[]; target: unknown; world?: string }]) => [o.files[0], o.target, o.world])
    expect(files).toEqual([
      ['fremmusic/relay.js', { tabId: 9, frameIds: [0] }, undefined],
      ['fremmusic/hook.js', { tabId: 9, frameIds: [0] }, 'MAIN'],
    ])
    expect(f.store.session.fremmusicTabs['9']).toMatchObject({ manual: true })
    f.greet()
    await f.music.onPageEvent(report(), sender({ url: RADIO }, { id: 9, url: RADIO }))
    expect(f.states().at(-1)!.track).toMatchObject({ tabId: 9, host: 'radio.example.org' })
  })

  it('answers nomedia for a tab with no media, and error for an incognito or unknown tab', async () => {
    const quiet = await makeFremmusic({ hosts: [], open: [{ id: 9, url: RADIO, windowId: 1 }], media: false })
    expect(await quiet.music.sendTab(9)).toBe('nomedia')
    expect(quiet.store.session.fremmusicTabs?.['9']).toBeUndefined()
    const f = await makeFremmusic({ open: [{ id: 8, url: RADIO, windowId: 1, incognito: true }] })
    expect(await f.music.sendTab(8)).toBe('error')
    expect(await f.music.sendTab(42)).toBe('error')
    expect(await f.music.sendTab(-1)).toBe('error')
    expect(f.store.session.fremmusicTabs?.['8']).toBeUndefined()
  })

  it("refuses to send one of Fremkit's own pages, before it looks at the tab", async () => {
    const f = await makeFremmusic({ hosts: [], open: [{ id: 9, url: 'http://127.0.0.1:4242/admin', windowId: 1 }, { id: 10, url: 'https://app.localhost:4243/', windowId: 1 }] })
    expect(await f.music.sendTab(9)).toBe('error')
    expect(await f.music.sendTab(10)).toBe('error')
    expect(f.api.scripting.executeScript).not.toHaveBeenCalled()
    expect(f.store.session.fremmusicTabs?.['9']).toBeUndefined()
    // The popup neither looks at such a tab nor offers its buttons there.
    const popup = source('popup.js')
    expect(popup).toContain('!tab.incognito && !isFremkitUrl(tab.url)')
    expect(popup).toContain("$('fremmusicsend').hidden = !media || own || Boolean(followed)")
    expect(popup).toMatch(/\$\('fremmusicalways'\)\.hidden = !media \|\| own \|\|/)
  })

  it('never drops a manual tab on loading alone: a route change (loading, then complete) with a live relay keeps it', async () => {
    const f = await makeFremmusic({ hosts: [], open: [{ id: 9, url: RADIO, windowId: 1 }] })
    f.greet()
    await f.music.sendTab(9)
    expect(f.store.session.fremmusicTabs['9']).toMatchObject({ manual: true, documentId: 'DOC1' })
    await f.music.onPageEvent(report(), sender({ url: RADIO }, { id: 9, url: RADIO }))
    f.api.tabs.sendMessage.mockImplementation(async () => ({ ok: true }))
    // A loading without a URL (a reload starting) asks nothing: the complete will.
    await f.music.onTabUpdated(9, { status: 'loading' }, { id: 9, url: RADIO })
    expect(f.api.tabs.sendMessage).not.toHaveBeenCalled()
    // A pushState route change, as Chrome often reports it: loading with the URL, then complete.
    await f.music.onTabUpdated(9, { status: 'loading', url: `${RADIO}station/2` }, { id: 9, url: `${RADIO}station/2` })
    expect(f.api.tabs.sendMessage).toHaveBeenCalledWith(9, { type: 'fremmusic.ping' }, { documentId: 'DOC1' })
    expect(f.store.session.fremmusicTabs['9']).toBeDefined()
    await f.music.onTabUpdated(9, { status: 'complete' }, { id: 9, url: `${RADIO}station/2` })
    expect(f.api.tabs.sendMessage).toHaveBeenCalledTimes(2)
    expect(f.store.session.fremmusicTabs['9']).toBeDefined()
    expect(f.states().at(-1)!.track).toMatchObject({ tabId: 9 })
  })

  it('drops a manual tab when its document no longer answers the ping', async () => {
    const f = await makeFremmusic({ hosts: [], open: [{ id: 9, url: RADIO, windowId: 1 }] })
    f.greet()
    await f.music.sendTab(9)
    await f.music.onPageEvent(report(), sender({ url: RADIO }, { id: 9, url: RADIO }))
    f.api.tabs.sendMessage.mockImplementation(async () => {
      throw new Error('No document')
    })
    await f.music.onTabUpdated(9, { status: 'complete' }, { id: 9, url: 'https://other.example.com/' })
    expect(f.store.session.fremmusicTabs['9']).toBeUndefined()
    expect(f.states().at(-1)!.track).toBeNull()
  })

  it('drops a manual tab at the loading of another document, before any complete', async () => {
    const f = await makeFremmusic({ hosts: [], open: [{ id: 9, url: RADIO, windowId: 1 }] })
    f.greet()
    await f.music.sendTab(9)
    await f.music.onPageEvent(report(), sender({ url: RADIO }, { id: 9, url: RADIO }))
    // The navigation committed: the old document, and its relay, are gone.
    f.api.tabs.sendMessage.mockImplementation(async () => {
      throw new Error('No document')
    })
    await f.music.onTabUpdated(9, { status: 'loading', url: 'https://other.example.com/' }, { id: 9, url: 'https://other.example.com/' })
    expect(f.store.session.fremmusicTabs['9']).toBeUndefined()
    expect(f.states().at(-1)!.track).toBeNull()
  })

  it('drops a manual tab when its top frame reports from another document', async () => {
    const f = await makeFremmusic({ hosts: [], open: [{ id: 9, url: RADIO, windowId: 1 }] })
    f.greet()
    await f.music.sendTab(9)
    await f.music.onPageEvent(report(), sender({ url: RADIO }, { id: 9, url: RADIO }))
    expect(f.states().at(-1)!.track).toMatchObject({ tabId: 9 })
    await f.music.onPageEvent(report({ title: 'Other' }), sender({ url: RADIO, documentId: 'DOC2' }, { id: 9, url: RADIO }))
    expect(f.store.session.fremmusicTabs['9']).toBeUndefined()
    expect(f.states().at(-1)!.track).toBeNull()
  })

  it('keeps a listed-host tab across loads, and drops it when it leaves the list', async () => {
    const f = await makeFremmusic()
    f.greet()
    await f.music.onPageEvent(report(), sender())
    await f.music.onTabUpdated(7, { status: 'loading' }, { id: 7, url: MUSIC })
    expect(f.store.session.fremmusicTabs['7']).toBeDefined()
    await f.music.onTabUpdated(7, { status: 'loading', url: RADIO }, { id: 7, url: RADIO })
    expect(f.store.session.fremmusicTabs['7']).toBeUndefined()
  })

  it("clears a listed tab's track when it loads a page with no media: the new top frame's empty report", async () => {
    const f = await makeFremmusic()
    f.greet()
    await f.music.onPageEvent(report(), sender())
    expect(f.states().at(-1)!.track).toMatchObject({ tabId: 7, playing: true })
    await f.music.onTabUpdated(7, { status: 'loading' }, { id: 7, url: MUSIC })
    await f.music.onTabUpdated(7, { status: 'complete' }, { id: 7, url: MUSIC })
    // Still playing as far as the worker knows, until the new page's hook reports.
    expect(f.states().at(-1)!.track).toMatchObject({ tabId: 7 })
    // What hook.js sends at install in a top frame with nothing to tell.
    const empty = { target: 'worker', type: 'music.event', kind: 'media', playing: false, readAt: 6_000, actions: [] }
    await f.music.onPageEvent(empty, sender({ documentId: 'DOC2' }))
    expect(f.states().at(-1)!.track).toBeNull()
    expect(f.music.active()).toBe(false)
  })

  it('always shows a site: its exact host listed once with the owned flag, scripts registered, the tab kept', async () => {
    const f = await makeFremmusic({ hosts: [], granted: [], open: [{ id: 9, url: 'https://eu.radio.example.org/live', windowId: 1 }] })
    f.greet()
    await f.music.sendTab(9)
    await f.music.onPageEvent(report(), sender({ url: 'https://eu.radio.example.org/live' }, { id: 9, url: 'https://eu.radio.example.org/live' }))
    // The popup obtained the permission before it says so.
    f.grants.origins.push('http://eu.radio.example.org/*', 'https://eu.radio.example.org/*')
    expect(await f.music.alwaysShow(9, true)).toBe(true)
    expect(await f.music.alwaysShow(9, false)).toBe(true)
    expect(f.store.local.fremmusic.hosts).toEqual([{ pattern: 'eu.radio.example.org', owned: true }])
    expect(f.registered()[0].matches).toEqual(['http://eu.radio.example.org/*', 'https://eu.radio.example.org/*'])
    expect(f.store.session.fremmusicTabs['9']).toMatchObject({ manual: false })
    // Now a listed host: a reload keeps it.
    await f.music.onTabUpdated(9, { status: 'loading' }, { id: 9, url: 'https://eu.radio.example.org/live' })
    expect(f.store.session.fremmusicTabs['9']).toBeDefined()
  })

  describe("Always show this site when Chrome's prompt closes the popup", () => {
    const LIVE = 'https://eu.radio.example.org/live'
    const LIVE_ORIGINS = ['http://eu.radio.example.org/*', 'https://eu.radio.example.org/*']
    const added = (f: Awaited<ReturnType<typeof makeFremmusic>>) => f.api.permissions.onAdded.addListener.mock.calls[0][0] as (p: { origins?: string[] }) => Promise<void>

    it('lists the host when the grant lands after the expect, owned when the origins were not granted before', async () => {
      const f = await makeFremmusic({ hosts: [], granted: [], open: [{ id: 9, url: LIVE, windowId: 1 }] })
      await f.music.expectGrant(9)
      // The popup is gone; Chrome grants the origins.
      f.grants.origins.push(...LIVE_ORIGINS)
      await added(f)({ origins: LIVE_ORIGINS })
      expect(f.store.local.fremmusic.hosts).toEqual([{ pattern: 'eu.radio.example.org', owned: true }])
      expect(f.registered()[0].matches).toEqual(LIVE_ORIGINS)
    })

    it('lists it not owned when the origins were granted before the expect', async () => {
      const f = await makeFremmusic({ hosts: [], granted: LIVE_ORIGINS, open: [{ id: 9, url: LIVE, windowId: 1 }] })
      await f.music.expectGrant(9)
      await added(f)({ origins: LIVE_ORIGINS })
      expect(f.store.local.fremmusic.hosts).toEqual([{ pattern: 'eu.radio.example.org', owned: false }])
    })

    it("takes the popup's owned, read when it opened, over a cold worker's late read after a fast Allow", async () => {
      // The worker reads the permissions only after Chrome already granted them.
      const f = await makeFremmusic({ hosts: [], granted: LIVE_ORIGINS, open: [{ id: 9, url: LIVE, windowId: 1 }] })
      await f.music.expectGrant(9, true)
      expect(f.store.session.fremmusicExpect).toMatchObject({ owned: true })
      await added(f)({ origins: LIVE_ORIGINS })
      expect(f.store.local.fremmusic.hosts).toEqual([{ pattern: 'eu.radio.example.org', owned: true }])
      // The popup saw them granted already: not Fremmusic's to give back.
      const held = await makeFremmusic({ hosts: [], granted: [], open: [{ id: 9, url: LIVE, windowId: 1 }] })
      await held.music.expectGrant(9, false)
      expect(held.store.session.fremmusicExpect).toMatchObject({ owned: false })
    })

    it('reads owned itself when the popup sends none, or something else than a boolean', async () => {
      for (const owned of [undefined, 'yes', 1]) {
        const f = await makeFremmusic({ hosts: [], granted: [], open: [{ id: 9, url: LIVE, windowId: 1 }] })
        await f.music.expectGrant(9, owned)
        expect(f.store.session.fremmusicExpect, String(owned)).toMatchObject({ owned: true })
      }
    })

    it('does nothing for a grant that lands after 60 s', async () => {
      const f = await makeFremmusic({ hosts: [], granted: [], open: [{ id: 9, url: LIVE, windowId: 1 }] })
      await f.music.expectGrant(9)
      await f.advance(60_001)
      f.grants.origins.push(...LIVE_ORIGINS)
      await added(f)({ origins: LIVE_ORIGINS })
      expect(f.store.local.fremmusic.hosts).toEqual([])
    })

    it('does nothing for a grant of other origins, or after the tab moved to another host', async () => {
      const f = await makeFremmusic({ hosts: [], granted: [], open: [{ id: 9, url: LIVE, windowId: 1 }] })
      await f.music.expectGrant(9)
      f.grants.origins.push('https://other.example.com/*')
      await added(f)({ origins: ['https://other.example.com/*'] })
      expect(f.store.local.fremmusic.hosts).toEqual([])
      f.tabs.set(9, { id: 9, url: 'https://other.example.com/', windowId: 1 })
      f.grants.origins.push(...LIVE_ORIGINS)
      await added(f)({ origins: LIVE_ORIGINS })
      expect(f.store.local.fremmusic.hosts).toEqual([])
    })

    it("lists the host once when the popup's own fremmusicAlways follows, whichever comes first, with the worker's owned", async () => {
      for (const popupFirst of [false, true]) {
        const f = await makeFremmusic({ hosts: [], granted: [], open: [{ id: 9, url: LIVE, windowId: 1 }] })
        await f.music.expectGrant(9)
        f.grants.origins.push(...LIVE_ORIGINS)
        // The popup says false (it raced Chrome); the worker looked before the grant.
        if (popupFirst) {
          expect(await f.music.alwaysShow(9, false)).toBe(true)
          await added(f)({ origins: LIVE_ORIGINS })
        } else {
          await added(f)({ origins: LIVE_ORIGINS })
          expect(await f.music.alwaysShow(9, false)).toBe(true)
        }
        expect(f.store.local.fremmusic.hosts, String(popupFirst)).toEqual([{ pattern: 'eu.radio.example.org', owned: true }])
      }
    })

    it('expects nothing for an incognito tab or a host the parser refuses', async () => {
      const f = await makeFremmusic({ hosts: [], granted: [], open: [{ id: 9, url: 'http://localhost:8080/', windowId: 1 }, { id: 8, url: LIVE, windowId: 1, incognito: true }] })
      await f.music.expectGrant(9)
      await f.music.expectGrant(8)
      f.grants.origins.push(...LIVE_ORIGINS)
      await added(f)({ origins: LIVE_ORIGINS })
      expect(f.store.local.fremmusic.hosts).toEqual([])
      expect(f.store.session.fremmusicExpect ?? null).toBeNull()
    })

    it('keeps the expect across a worker restart, and the restarted worker lists the host on the grant', async () => {
      const f = await makeFremmusic({ hosts: [], granted: [], open: [{ id: 9, url: LIVE, windowId: 1 }] })
      await f.music.expectGrant(9)
      expect(f.store.session.fremmusicExpect).toMatchObject({ tabId: 9, pattern: 'eu.radio.example.org', owned: true })
      // A new worker on the same storage, 20 s later: only the session copy carries the announcement.
      const again = createFremmusic({ send: () => true, wantSocket: vi.fn(), api: f.api, now: () => 120_000, every: () => 1, stopEvery: () => undefined, fremplayTabId: () => null })
      await again.onServer({ type: 'none' })
      const listener = f.api.permissions.onAdded.addListener.mock.calls[1][0] as (p: { origins?: string[] }) => Promise<void>
      f.grants.origins.push(...LIVE_ORIGINS)
      await listener({ origins: LIVE_ORIGINS })
      expect(f.store.local.fremmusic.hosts).toEqual([{ pattern: 'eu.radio.example.org', owned: true }])
      expect(f.store.session.fremmusicExpect).toBeNull()
    })

    it('waits for both origins: a grant of one alone keeps the expect, the second lists the host', async () => {
      const f = await makeFremmusic({ hosts: [], granted: [], open: [{ id: 9, url: LIVE, windowId: 1 }] })
      await f.music.expectGrant(9)
      f.grants.origins.push(LIVE_ORIGINS[1])
      await added(f)({ origins: [LIVE_ORIGINS[1]] })
      expect(f.store.local.fremmusic.hosts).toEqual([])
      f.grants.origins.push(LIVE_ORIGINS[0])
      await added(f)({ origins: [LIVE_ORIGINS[0]] })
      expect(f.store.local.fremmusic.hosts).toEqual([{ pattern: 'eu.radio.example.org', owned: true }])
    })

    it('drops the expect when the popup says the prompt was refused', async () => {
      const f = await makeFremmusic({ hosts: [], granted: [], open: [{ id: 9, url: LIVE, windowId: 1 }] })
      await f.music.expectGrant(9)
      // Another tab's cancel leaves it.
      await f.music.cancelGrant(8)
      expect(f.store.session.fremmusicExpect).toMatchObject({ tabId: 9 })
      await f.music.cancelGrant(9)
      expect(f.store.session.fremmusicExpect).toBeNull()
      // The user grants the host later from Chrome's settings: not listed by this announcement.
      f.grants.origins.push(...LIVE_ORIGINS)
      await added(f)({ origins: LIVE_ORIGINS })
      expect(f.store.local.fremmusic.hosts).toEqual([])
    })
  })

  it('refuses to list a host the parser refuses, an incognito tab or an unknown one', async () => {
    const f = await makeFremmusic({ hosts: [], open: [{ id: 9, url: 'http://localhost:8080/', windowId: 1 }, { id: 8, url: RADIO, windowId: 1, incognito: true }] })
    expect(await f.music.alwaysShow(9, true)).toBe(false)
    expect(await f.music.alwaysShow(8, true)).toBe(false)
    expect(await f.music.alwaysShow(42, true)).toBe(false)
    expect(f.store.local.fremmusic.hosts).toEqual([])
  })

  it('does nothing for a stale music.command naming a tab it does not follow', async () => {
    const f = await makeFremmusic()
    await f.music.onServer({ type: 'music.command', tabId: 42, action: 'play' })
    await f.music.onServer({ type: 'music.command', tabId: 42, action: 'focus' })
    expect(f.api.tabs.sendMessage).not.toHaveBeenCalled()
    expect(f.api.tabs.update).not.toHaveBeenCalled()
    expect(f.api.windows.update).not.toHaveBeenCalled()
  })

  it('runs a command in the frame that last reported, and refuses a bad one', async () => {
    const f = await makeFremmusic()
    await f.music.onPageEvent(report(), sender({ frameId: 3 }))
    await f.music.onServer({ type: 'music.command', tabId: 7, action: 'next' })
    await f.music.onServer({ type: 'music.command', tabId: 7, action: 'seek', position: 42 })
    await f.music.onServer({ type: 'music.command', tabId: 7, action: 'seek', position: -1 })
    await f.music.onServer({ type: 'music.command', tabId: 7, action: 'dance' })
    expect(f.api.tabs.sendMessage.mock.calls).toEqual([
      [7, { type: 'fremmusic.command', action: 'next' }, { frameId: 3 }],
      [7, { type: 'fremmusic.command', action: 'seek', position: 42 }, { frameId: 3 }],
    ])
  })

  describe('frames of one listed tab', () => {
    const frame = (frameId: number) => sender({ frameId, documentId: `FRAME${frameId}` })

    it("keeps each frame's track: a paused frame's report does not hide another frame's playing one", async () => {
      const f = await makeFremmusic()
      f.greet()
      await f.music.onPageEvent(report({ title: 'Playing' }), frame(3))
      await f.music.onPageEvent(report({ title: 'Paused', playing: false }), frame(5))
      expect(f.states().at(-1)!.track).toMatchObject({ tabId: 7, title: 'Playing', playing: true })
      // The command goes to the frame shown.
      await f.music.onServer({ type: 'music.command', tabId: 7, action: 'pause' })
      expect(f.api.tabs.sendMessage).toHaveBeenLastCalledWith(7, { type: 'fremmusic.command', action: 'pause' }, { frameId: 3 })
    })

    it("does not let a frame's empty report hide another frame's track", async () => {
      const f = await makeFremmusic()
      f.greet()
      await f.music.onPageEvent(report({ title: 'Playing' }), frame(3))
      await f.music.onPageEvent({ type: 'music.event', kind: 'media', playing: false, actions: [] }, frame(0))
      expect(f.states().at(-1)!.track).toMatchObject({ title: 'Playing' })
      expect(f.music.active()).toBe(true)
      // The frame itself clearing its track lets the tab go.
      await f.music.onPageEvent({ type: 'music.event', kind: 'media', playing: false, actions: [] }, frame(3))
      expect(f.states().at(-1)!.track).toBeNull()
    })

    it('shows the most recent report when none plays, and the playing one as soon as one does', async () => {
      const f = await makeFremmusic()
      f.greet()
      await f.music.onPageEvent(report({ title: 'Three', playing: false }), frame(3))
      await f.music.onPageEvent(report({ title: 'Five', playing: false }), frame(5))
      expect(f.states().at(-1)!.track).toMatchObject({ title: 'Five' })
      await f.music.onPageEvent(report({ title: 'Three', playing: true }), frame(3))
      expect(f.states().at(-1)!.track).toMatchObject({ title: 'Three', playing: true })
      expect(f.store.session.fremmusicTabs['7']).toMatchObject({ frameId: 3 })
    })

    it("forgets the old page's frames when the top frame reports from a new document", async () => {
      const f = await makeFremmusic()
      f.greet()
      await f.music.onPageEvent(report({ title: 'Top' }), sender())
      await f.music.onPageEvent(report({ title: 'Embedded' }), frame(3))
      // The tab reloads: the new top document has nothing yet.
      await f.music.onPageEvent({ type: 'music.event', kind: 'media', playing: false, actions: [] }, sender({ documentId: 'DOC2' }))
      expect(f.states().at(-1)!.track).toBeNull()
      expect(f.store.session.fremmusicTabs['7'].frames).toEqual([])
    })

    it('keeps the frames across a worker restart', async () => {
      const f = await makeFremmusic()
      await f.music.onPageEvent(report({ title: 'Playing' }), frame(3))
      await f.music.onPageEvent(report({ title: 'Paused', playing: false }), frame(5))
      const sent: Array<{ type: string; track?: unknown }> = []
      const again = createFremmusic({ send: (m: { type: string }) => (sent.push(m), true), wantSocket: vi.fn(), api: f.api, now: () => 200_000, every: () => 1, stopEvery: () => undefined, fremplayTabId: () => null })
      await again.onServer({ type: 'none' })
      await again.onPageEvent({ type: 'music.event', kind: 'media', playing: false, actions: [] }, frame(5))
      again.onReady({ type: 'ready', protocol: 2, modules: { fremmusic: true } })
      await f.flush()
      expect(sent.at(-1)).toMatchObject({ type: 'music.state', track: { tabId: 7, title: 'Playing' } })
    })
  })

  it('focuses the tab and its window on focus', async () => {
    const f = await makeFremmusic({ open: [{ id: 7, url: MUSIC, windowId: 4 }] })
    await f.music.onPageEvent(report(), sender())
    await f.music.onServer({ type: 'music.command', tabId: 7, action: 'focus' })
    expect(f.api.tabs.update).toHaveBeenCalledWith(7, { active: true })
    expect(f.api.windows.update).toHaveBeenCalledWith(4, { focused: true })
  })

  it('keeps its tabs across a worker restart, minus the ones that closed', async () => {
    const f = await makeFremmusic({ open: [{ id: 7, url: MUSIC, windowId: 1 }] })
    await f.music.onPageEvent(report(), sender())
    f.store.session.fremmusicTabs['11'] = { manual: true, incognito: false, startedAt: 1, track: null, frameId: 0 }
    f.store.session.fremmusicTabs['12'] = { manual: true, incognito: true, startedAt: 1, track: null, frameId: 0 }
    const sent: Array<{ type: string; track?: unknown }> = []
    const again = createFremmusic({ send: (m: { type: string }) => (sent.push(m), true), wantSocket: vi.fn(), api: f.api, now: () => 200_000, every: () => 1, stopEvery: () => undefined, fremplayTabId: () => null })
    await again.onServer({ type: 'none' })
    again.onReady({ type: 'ready', protocol: 2, modules: { fremmusic: true } })
    await f.flush()
    expect(Object.keys(f.store.session.fremmusicTabs)).toEqual(['7'])
    expect(sent.at(-1)).toMatchObject({ type: 'music.state', track: { tabId: 7, title: 'Song', startedAt: 100_000 } })
  })
})

describe('worker.js wires Fremmusic', () => {
  const worker = source('worker.js')

  it('announces its module in hello beside Fremdev', () => {
    expect(worker).toContain('[...fremdev.modules(), ...fremmusic.modules()]')
  })

  it('takes a page event before the own-context check, from the sender', () => {
    const listener = worker.slice(worker.indexOf('chrome.runtime.onMessage.addListener('))
    const at = listener.indexOf("msg.type === 'music.event'")
    expect(at).toBeGreaterThan(0)
    expect(at).toBeLessThan(listener.indexOf('isOwnContext(sender, OWN)'))
    expect(listener).toContain('fremmusic.onPageEvent(msg, sender)')
  })

  it('hears every ready and every closed socket', () => {
    const ready = worker.slice(worker.indexOf("case 'ready':"), worker.indexOf("case 'tab.accepted':"))
    expect(ready).toContain('fremmusic.onReady(msg)')
    expect(ready.indexOf('fremmusic.onReady')).toBeLessThan(ready.indexOf('if (local.revoked) await'))
    for (const [from, to] of [['socket.onclose = ', 'function impostor('], ['function impostor(', 'function retry('], ['function closeSocket(', 'function reconnectNow(']]) {
      expect(worker.slice(worker.indexOf(from), worker.indexOf(to)), from).toContain('fremmusic.socketClosed()')
    }
    expect(worker).toMatch(/case 'music\.command':\n\s+return fremmusic\.onServer\(msg\)/)
  })

  it('wants the socket while Fremmusic is active, and takes the popup messages', () => {
    expect(worker.slice(worker.indexOf('const wanted = '), worker.indexOf('const quiet = '))).toContain('fremmusic.active()')
    for (const type of ['fremmusicOn', 'fremmusicOff', 'fremmusicHosts', 'fremmusicSend', 'fremmusicAlways', 'expectMusicGrant', 'cancelMusicGrant']) {
      expect(worker.indexOf(`case '${type}':`), type).toBeGreaterThan(worker.indexOf('isOwnContext(sender, OWN)'))
    }
    expect(worker).toContain('fremplayTabId: () => session.share?.tabId ?? null')
    // The popup's owned, read when it opened, goes with the announcement.
    expect(worker).toContain('fremmusic.expectGrant(msg.tabId, msg.owned)')
    const popup = source('popup.js')
    expect(popup).toMatch(/musicHeld = await chrome\.permissions\.contains\(\{ origins: host\.permissions \}\)/)
    expect(popup).toContain("ask('expectMusicGrant', typeof musicHeld === 'boolean' ? { tabId: tab.id, owned: !musicHeld } : { tabId: tab.id })")
    // Every place a share ends rechecks the shown tab, the stale one cleared at boot included.
    const boot = worker.slice(worker.indexOf('const ready = (async () => {'), worker.indexOf('async function saveLocal('))
    expect(boot).toMatch(/await saveSession\(\{ share: null \}\)\n(\s+\/\/.*\n)*\s+fremmusic\.recheck\(\)/)
    expect(worker).toContain('fremmusic.onTabRemoved(tabId)')
    expect(worker).toContain('fremmusic.onTabUpdated(tabId, changeInfo, tab)')
  })
})
