import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, type Config } from '../src/config/schema.js'
import { createArtworkCache, type ArtworkCache } from '../src/companion/artwork.js'
import { COMPANION_MUSIC_CHANNEL, COMPANION_MUSIC_COVER_CHANNEL, CompanionMusic, coverKeyOf, createMusicCoverProvider, createMusicProvider, MUSIC_PUBLISH_MS } from '../src/companion/music.js'
import type { MusicTrack, ServerMessage } from '../src/companion/protocol.js'
import { tr } from '../src/i18n.js'
import type { PublicFetch } from '../src/net/pinned.js'
import type { CommandContext } from '../src/providers/types.js'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const LOCAL: CommandContext = { loopback: true, paired: false }
const PAIRED: CommandContext = { loopback: false, paired: true, deviceId: 'ipad-1' }
const INSTANCE = 'tile-1'

function track(over: Partial<MusicTrack> = {}): MusicTrack {
  return {
    tabId: 7,
    startedAt: 1_000,
    host: 'music.example.com',
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    artwork: null,
    playing: true,
    position: 10,
    duration: 200,
    rate: 1,
    readAt: 1_000,
    actions: ['play', 'pause', 'previous', 'next', 'seek'],
    ...over,
  }
}

/** A cache that never fetches: `get` answers from `ready`, `want` records its callers. */
function stubArtwork(): ArtworkCache & { ready: Map<string, string>; waiting: Map<string, () => void>; pinned: Array<string | null> } {
  const ready = new Map<string, string>()
  const waiting = new Map<string, () => void>()
  const pinned: Array<string | null> = []
  return {
    ready,
    waiting,
    pinned,
    pin: (url) => { pinned.push(url) },
    get: (url) => (url.startsWith('data:') ? url : ready.get(url) ?? null),
    want: (url, onReady) => {
      if (!url.startsWith('data:') && onReady) waiting.set(url, onReady)
      return Promise.resolve()
    },
  }
}

function setup(artwork: ArtworkCache = stubArtwork()) {
  const send = vi.fn<(deviceId: string, msg: ServerMessage) => void>()
  const changed = vi.fn<() => void>()
  const coverChanged = vi.fn<() => void>()
  const music = new CompanionMusic({ send, changed, coverChanged, artwork })
  return { send, changed, coverChanged, music }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('CompanionMusic', () => {
  it('is not linked and shows nothing until an install connects', () => {
    const { music } = setup()
    expect(music.snapshot()).toEqual({ linked: false, track: null })
    music.connect(A)
    expect(music.snapshot()).toEqual({ linked: true, track: null })
  })

  it('shows the most recently started track across installs', () => {
    const { music } = setup()
    music.connect(A)
    music.connect(B)
    music.onState(A, track({ tabId: 1, startedAt: 5_000, title: 'Later' }))
    music.onState(B, track({ tabId: 2, startedAt: 2_000, title: 'Earlier' }))
    expect(music.snapshot().track).toMatchObject({ deviceId: A, tabId: 1, title: 'Later' })
    music.onState(B, track({ tabId: 2, startedAt: 9_000, title: 'Newest' }))
    expect(music.snapshot().track).toMatchObject({ deviceId: B, tabId: 2, title: 'Newest' })
  })

  it('breaks a tie on startedAt by device id', () => {
    const { music } = setup()
    music.connect(B)
    music.connect(A)
    music.onState(B, track({ tabId: 2 }))
    music.onState(A, track({ tabId: 1 }))
    expect(music.snapshot().track).toMatchObject({ deviceId: A })
  })

  it('hands over to the other install when the shown one goes, then to nothing', () => {
    const { music } = setup()
    music.connect(A)
    music.connect(B)
    music.onState(A, track({ tabId: 1, startedAt: 5_000 }))
    music.onState(B, track({ tabId: 2, startedAt: 2_000 }))
    music.forget(A)
    expect(music.snapshot().track).toMatchObject({ deviceId: B, tabId: 2 })
    music.forget(B)
    expect(music.snapshot()).toEqual({ linked: true, track: null })
    // Idempotent, including an id that never connected.
    music.forget(B)
    music.forget('33333333-3333-4333-8333-333333333333')
  })

  it('ignores a state from an install that is not connected', () => {
    const { music } = setup()
    music.onState(A, track())
    expect(music.snapshot().track).toBeNull()
  })

  it('a null state removes that install’s track', () => {
    const { music } = setup()
    music.connect(A)
    music.onState(A, track())
    music.onState(A, null)
    expect(music.snapshot().track).toBeNull()
  })

  it('refuses a command for a tab that is not the shown one, and sends nothing', () => {
    const { music, send } = setup()
    music.connect(A)
    music.connect(B)
    music.onState(A, track({ tabId: 1, startedAt: 5_000 }))
    music.onState(B, track({ tabId: 2, startedAt: 2_000 }))
    // A stale tab on the shown install, and a real tab on an install that is not shown.
    expect(music.command(A, 99, 'next')).toBe(false)
    expect(music.command(B, 2, 'next')).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('refuses every command once nothing is shown', () => {
    const { music, send } = setup()
    music.connect(A)
    music.onState(A, track({ tabId: 1 }))
    music.forget(A)
    expect(music.command(A, 1, 'play')).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('sends a command for the shown tab to the install that owns it', () => {
    const { music, send } = setup()
    music.connect(A)
    music.connect(B)
    music.onState(A, track({ tabId: 1, startedAt: 2_000 }))
    music.onState(B, track({ tabId: 2, startedAt: 5_000 }))
    expect(music.command(B, 2, 'next')).toBe(true)
    expect(send).toHaveBeenCalledWith(B, { type: 'music.command', tabId: 2, action: 'next' })
  })

  it('carries the position of a seek, and only of a seek', () => {
    const { music, send } = setup()
    music.connect(A)
    music.onState(A, track({ tabId: 1 }))
    expect(music.command(A, 1, 'seek', 42.5)).toBe(true)
    expect(send).toHaveBeenLastCalledWith(A, { type: 'music.command', tabId: 1, action: 'seek', position: 42.5 })
    expect(music.command(A, 1, 'focus', 3)).toBe(true)
    expect(send).toHaveBeenLastCalledWith(A, { type: 'music.command', tabId: 1, action: 'focus' })
  })

  it('publishes ten states within MUSIC_PUBLISH_MS at most twice', () => {
    const { music, changed } = setup()
    music.connect(A)
    vi.advanceTimersByTime(MUSIC_PUBLISH_MS)
    changed.mockClear()
    for (let i = 0; i < 10; i++) {
      music.onState(A, track({ position: i }))
      vi.advanceTimersByTime(20)
    }
    vi.advanceTimersByTime(MUSIC_PUBLISH_MS)
    expect(changed.mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(changed.mock.calls.length).toBeLessThanOrEqual(2)
    // The trailing publish reads the last state.
    expect(music.snapshot().track?.position).toBe(9)
  })

  it('publishes the track at once with its coverKey, and the cover on its own channel once it is in', () => {
    const art = stubArtwork()
    const { music, changed, coverChanged } = setup(art)
    music.connect(A)
    vi.advanceTimersByTime(MUSIC_PUBLISH_MS)
    changed.mockClear()
    const url = 'https://img.example.com/cover.jpg'
    music.onState(A, track({ artwork: url }))
    expect(changed).toHaveBeenCalledTimes(1)
    const key = coverKeyOf(url)
    expect(music.snapshot().track).toMatchObject({ coverKey: key })
    expect(music.snapshot().track).not.toHaveProperty('artwork')
    expect(coverChanged).toHaveBeenCalledTimes(1)
    expect(music.coverSnapshot()).toEqual({ key, artwork: null })
    art.ready.set(url, 'data:image/jpeg;base64,AAAA')
    art.waiting.get(url)!()
    vi.advanceTimersByTime(MUSIC_PUBLISH_MS)
    expect(coverChanged).toHaveBeenCalledTimes(2)
    expect(music.coverSnapshot()).toEqual({ key, artwork: 'data:image/jpeg;base64,AAAA' })
    // The cover came in: the track channel has nothing new to say.
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('does not republish the cover while the position moves on the same track', () => {
    const art = stubArtwork()
    const url = 'https://img.example.com/cover.jpg'
    art.ready.set(url, 'data:image/jpeg;base64,AAAA')
    const { music, changed, coverChanged } = setup(art)
    music.connect(A)
    for (let i = 0; i < 5; i++) {
      music.onState(A, track({ artwork: url, position: i }))
      vi.advanceTimersByTime(1_000)
    }
    expect(changed.mock.calls.length).toBeGreaterThanOrEqual(5)
    expect(coverChanged).toHaveBeenCalledTimes(1)
  })

  it('publishes the cover again when the shown cover changes or goes', () => {
    const { music, coverChanged } = setup()
    music.connect(A)
    music.onState(A, track({ artwork: 'https://img.example.com/1.jpg' }))
    vi.advanceTimersByTime(MUSIC_PUBLISH_MS)
    music.onState(A, track({ artwork: 'https://img.example.com/2.jpg' }))
    vi.advanceTimersByTime(MUSIC_PUBLISH_MS)
    expect(music.coverSnapshot().key).toBe(coverKeyOf('https://img.example.com/2.jpg'))
    music.forget(A)
    vi.advanceTimersByTime(MUSIC_PUBLISH_MS)
    expect(coverChanged).toHaveBeenCalledTimes(3)
    expect(music.coverSnapshot()).toEqual({ key: null, artwork: null })
  })

  it('passes a page’s data: artwork through as is, on the cover channel', () => {
    const { music } = setup()
    music.connect(A)
    const data = 'data:image/png;base64,iVBORw0KGgo='
    music.onState(A, track({ artwork: data }))
    expect(music.coverSnapshot()).toEqual({ key: coverKeyOf(data), artwork: data })
  })

  it('with the real cache, a cover that fails leaves artwork null', async () => {
    vi.useRealTimers()
    const fetch = vi.fn(async () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }))
    const real = createArtworkCache({ fetch, isPrivate: async () => false })
    const settled: Promise<void>[] = []
    const artwork: ArtworkCache = { get: real.get, pin: real.pin, want: (url, onReady) => { const p = real.want(url, onReady); settled.push(p); return p } }
    const { music } = setup(artwork)
    music.connect(A)
    music.onState(A, track({ artwork: 'https://img.example.com/cover.jpg' }))
    await Promise.all(settled)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(music.coverSnapshot()).toEqual({ key: coverKeyOf('https://img.example.com/cover.jpg'), artwork: null })
  })
})

describe('CompanionMusic and the cover cache', () => {
  it('pins the shown cover, and lets it go when another or none shows', () => {
    const art = stubArtwork()
    const { music } = setup(art)
    music.connect(A)
    music.onState(A, track({ artwork: 'https://img.example.com/1.jpg' }))
    expect(art.pinned.at(-1)).toBe('https://img.example.com/1.jpg')
    music.onState(A, track({ artwork: 'https://img.example.com/2.jpg' }))
    expect(art.pinned.at(-1)).toBe('https://img.example.com/2.jpg')
    music.forget(A)
    expect(art.pinned.at(-1)).toBeNull()
  })

  it("fetches only the shown track's cover: another install's is asked once it shows", () => {
    const art = stubArtwork()
    const { music } = setup(art)
    music.connect(A)
    music.connect(B)
    music.onState(A, track({ tabId: 1, startedAt: 5_000, artwork: 'https://img.example.com/shown.jpg' }))
    music.onState(B, track({ tabId: 2, startedAt: 2_000, artwork: 'https://img.example.com/hidden.jpg' }))
    expect([...art.waiting.keys()]).toEqual(['https://img.example.com/shown.jpg'])
    music.forget(A)
    expect([...art.waiting.keys()]).toEqual(['https://img.example.com/shown.jpg', 'https://img.example.com/hidden.jpg'])
  })

  it('with the real cache, a page rotating its artwork fetches at most 2 at once, and never a cover no longer shown', async () => {
    vi.useRealTimers()
    const open: Array<() => void> = []
    let running = 0
    let most = 0
    const fetch = vi.fn<PublicFetch>(async () => {
      running++
      most = Math.max(most, running)
      await new Promise<void>((resolve) => open.push(resolve))
      running--
      return new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'image/png' } })
    })
    const cache = createArtworkCache({ fetch, isPrivate: async () => false })
    const { music } = setup(cache)
    music.connect(A)
    const url = (i: number) => `https://img.example.com/rotating-${i}.png`
    for (let i = 0; i < 10; i++) {
      music.onState(A, track({ artwork: url(i), position: i }))
      await new Promise((r) => setTimeout(r, 0))
    }
    // The first two went out; the ones shown while they hang were dropped, the last one waits.
    expect(fetch.mock.calls.map(([u]) => u)).toEqual([url(0), url(1)])
    while (open.length > 0) {
      open.shift()!()
      await new Promise((r) => setTimeout(r, 0))
    }
    expect(fetch.mock.calls.map(([u]) => u)).toEqual([url(0), url(1), url(9)])
    expect(most).toBeLessThanOrEqual(2)
    expect(music.coverSnapshot()).toEqual({ key: coverKeyOf(url(9)), artwork: 'data:image/png;base64,AQ==' })
  })

  it('keeps the shown cover however many others the cache fetches meanwhile', async () => {
    const fetch = vi.fn(async () => new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'image/png' } }))
    const cache = createArtworkCache({ fetch, isPrivate: async () => false })
    const { music } = setup(cache)
    const url = 'https://img.example.com/shown.png'
    music.connect(A)
    music.onState(A, track({ artwork: url }))
    await cache.want(url)
    for (let i = 0; i < 40; i++) await cache.want(`https://img.example.com/other-${i}.png`)
    expect(music.coverSnapshot()).toEqual({ key: coverKeyOf(url), artwork: 'data:image/png;base64,AQ==' })
  })
})

describe('createMusicProvider', () => {
  const config: Config = { ...DEFAULT_CONFIG, locale: 'en' }

  function provider() {
    const t = setup()
    t.music.connect(A)
    t.music.onState(A, track({ tabId: 1 }))
    return { ...t, provider: createMusicProvider({ music: t.music, config: () => config }) }
  }

  it('names the cover channel in the companion family', () => {
    expect(COMPANION_MUSIC_COVER_CHANNEL).toBe('companion:music:cover')
  })

  it('publishes the snapshot on companion:music', async () => {
    const { provider: p } = provider()
    expect(p.channel).toBe(COMPANION_MUSIC_CHANNEL)
    expect(COMPANION_MUSIC_CHANNEL).toBe('companion:music')
    expect(await p.poll!()).toMatchObject({ linked: true, track: { deviceId: A, tabId: 1 } })
  })

  it('refuses a command that does not come from this Mac', async () => {
    const { provider: p, send } = provider()
    for (const ctx of [PAIRED, undefined]) {
      await expect(p.commands!.next({ deviceId: A, tabId: 1, instanceId: INSTANCE }, ctx)).rejects.toThrow(tr('en', 'provider.localOnly'))
    }
    expect(send).not.toHaveBeenCalled()
  })

  it('refuses a bad payload', async () => {
    const { provider: p, send } = provider()
    const bad = [
      null,
      { deviceId: A, tabId: '1', instanceId: INSTANCE },
      { deviceId: 'not-a-uuid', tabId: 1, instanceId: INSTANCE },
      { deviceId: A, tabId: 1, instanceId: INSTANCE, extra: true },
      { deviceId: A, tabId: -1, instanceId: INSTANCE },
    ]
    for (const payload of bad) {
      await expect(p.commands!.play(payload, LOCAL)).rejects.toThrow(tr('en', 'provider.invalidPayload'))
    }
    for (const position of [-1, Number.NaN, Infinity, '3', undefined]) {
      await expect(p.commands!.seek({ deviceId: A, tabId: 1, instanceId: INSTANCE, position }, LOCAL)).rejects.toThrow(tr('en', 'provider.invalidPayload'))
    }
    expect(send).not.toHaveBeenCalled()
  })

  it('drives the shown tab', async () => {
    const { provider: p, send } = provider()
    for (const action of ['play', 'pause', 'previous', 'next', 'focus'] as const) {
      expect(await p.commands![action]({ deviceId: A, tabId: 1, instanceId: INSTANCE }, LOCAL)).toEqual({ ok: true })
      expect(send).toHaveBeenLastCalledWith(A, { type: 'music.command', tabId: 1, action })
    }
    expect(await p.commands!.seek({ deviceId: A, tabId: 1, instanceId: INSTANCE, position: 30 }, LOCAL)).toEqual({ ok: true })
    expect(send).toHaveBeenLastCalledWith(A, { type: 'music.command', tabId: 1, action: 'seek', position: 30 })
  })

  it('answers musicGone for a tap on a track that is no longer shown', async () => {
    const { provider: p, send } = provider()
    expect(await p.commands!.next({ deviceId: A, tabId: 2, instanceId: INSTANCE }, LOCAL)).toEqual({ ok: false, error: tr('en', 'companion.musicGone') })
    expect(send).not.toHaveBeenCalled()
  })

  it('in a demo, shows a fixed track and does nothing on a command', async () => {
    const { music, send } = setup()
    let now = 50_000
    const p = createMusicProvider({ music, demo: true, config: () => config, now: () => now })
    const snap = await p.poll!()
    expect(snap.linked).toBe(true)
    expect(snap.track).toMatchObject({
      title: 'Night Drive', artist: 'Example Artist', album: 'Demo Album', host: 'music.example.com',
      playing: true, position: 72, duration: 214,
    })
    expect(snap.track!.actions).toEqual(['play', 'pause', 'previous', 'next', 'seek'])
    const cover = await createMusicCoverProvider({ music, demo: true }).poll!()
    expect(cover.key).toBe(snap.track!.coverKey)
    expect(cover.artwork).toMatch(/^data:image\/svg\+xml/)
    // It plays on: a later poll is where interpolating from the first one would put it.
    now += 10_000
    const later = (await p.poll!()).track!
    expect(later.position).toBeCloseTo(82)
    expect(later.readAt).toBe(now)
    expect(later.position! - snap.track!.position!).toBeCloseTo((later.readAt - snap.track!.readAt) / 1000)
    expect(await p.commands!.next({ deviceId: snap.track!.deviceId, tabId: snap.track!.tabId, instanceId: INSTANCE }, LOCAL)).toEqual({ ok: true })
    expect(send).not.toHaveBeenCalled()
  })
})
