import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { COMPANION_MUSIC_CHANNEL, COMPANION_MUSIC_COVER_CHANNEL } from '../src/companion/music.js'
import { COMPANION_CHANNEL } from '../src/companion/provider.js'
import { WidgetCatalog } from '../src/widgets/catalog.js'

/**
 * The Fremmusic widget: its manifest as the catalogue reads it, and `widgets/fremmusic/logic.js`,
 * the pure half of the page — where the shown track is now, how a time reads, which buttons show,
 * which state a snapshot puts on screen and which cover goes with the track.
 */
const SHIPPED = fileURLToPath(new URL('../../widgets', import.meta.url))

interface Track {
  deviceId: string; tabId: number; host: string; title: string; artist: string; album: string
  coverKey: string | null; playing: boolean; position: number | null; duration: number | null
  rate: number; readAt: number; actions: string[]
}
interface Logic {
  positionAt(track: unknown, nowMs: number): number | null
  formatTime(seconds: unknown): string
  visibleButtons(actions: unknown, playing: boolean): string[]
  stateOf(music: unknown, companion: unknown): string
  coverOf(track: unknown, cover: unknown): string | null
  seekTo(track: unknown, fraction: number): number | null
  onMac(loc: unknown): boolean
}

async function loadLogic(): Promise<Logic> {
  const src = await readFile(fileURLToPath(new URL('../../widgets/fremmusic/logic.js', import.meta.url)), 'utf8')
  const scope: Record<string, unknown> = {}
  new Function('globalThis', src)(scope)
  expect(Object.keys(scope)).toEqual(['FremkitFremmusic'])
  return scope.FremkitFremmusic as Logic
}

const DEVICE = '5b1f7c1e-8d4e-4b8a-9c39-0a6f2c1d7e01'
const READ_AT = 1_000_000

function track(over: Partial<Track> = {}): Track {
  return {
    deviceId: DEVICE, tabId: 7, host: 'music.example.com', title: 'A song', artist: 'An artist', album: 'An album',
    coverKey: 'k1', playing: true, position: 10, duration: 200, rate: 1, readAt: READ_AT,
    actions: ['play', 'pause', 'previous', 'next', 'seek'], ...over,
  }
}

describe('the fremmusic manifest', () => {
  it('reads and commands the music channels, with no settings', async () => {
    const cat = new WidgetCatalog(SHIPPED)
    await cat.scan()
    expect(cat.errors.filter((e) => e.id === 'fremmusic')).toEqual([])
    const entry = cat.entry('fremmusic')!
    expect(entry.source).toBe('builtin')
    const m = entry.manifest
    expect(m.name).toEqual({ fr: 'Fremmusic', en: 'Fremmusic' })
    expect(m.category).toBe('media')
    expect(m.icon).toBe('music')
    expect(m.subscriptions).toEqual(expect.arrayContaining([COMPANION_MUSIC_CHANNEL, COMPANION_MUSIC_COVER_CHANNEL, COMPANION_CHANNEL]))
    expect(m.commands).toEqual([COMPANION_MUSIC_CHANNEL])
    expect(m.settingsSchema ?? {}).toEqual({})
    expect(m.compact).toEqual({ width: 6 })
  })
})

describe('positionAt', () => {
  it('advances with the time since the reading, at the playback rate', async () => {
    const L = await loadLogic()
    expect(L.positionAt(track(), READ_AT + 3000)).toBe(13)
    expect(L.positionAt(track({ rate: 2 }), READ_AT + 3000)).toBe(16)
  })

  it('stays put while paused', async () => {
    const L = await loadLogic()
    expect(L.positionAt(track({ playing: false }), READ_AT + 3000)).toBe(10)
  })

  it('stops at the duration', async () => {
    const L = await loadLogic()
    expect(L.positionAt(track({ position: 199 }), READ_AT + 5000)).toBe(200)
  })

  it('is null when the position is unknown or there is no track', async () => {
    const L = await loadLogic()
    expect(L.positionAt(track({ position: null }), READ_AT + 3000)).toBeNull()
    expect(L.positionAt(null, READ_AT)).toBeNull()
  })

  it('runs on without a duration, and never goes back before the reading', async () => {
    const L = await loadLogic()
    expect(L.positionAt(track({ duration: null }), READ_AT + 3000)).toBe(13)
    expect(L.positionAt(track(), READ_AT - 5000)).toBe(10)
  })
})

describe('formatTime', () => {
  it('reads m:ss, and h:mm:ss from an hour', async () => {
    const L = await loadLogic()
    expect(L.formatTime(72)).toBe('1:12')
    expect(L.formatTime(3725)).toBe('1:02:05')
    expect(L.formatTime(0)).toBe('0:00')
    expect(L.formatTime(59.9)).toBe('0:59')
  })

  it('reads nothing usable as zero', async () => {
    const L = await loadLogic()
    expect(L.formatTime(null)).toBe('0:00')
    expect(L.formatTime(-4)).toBe('0:00')
    expect(L.formatTime(Number.NaN)).toBe('0:00')
  })
})

describe('visibleButtons', () => {
  it('shows pause while playing when the site can pause, and only what the site supports', async () => {
    const L = await loadLogic()
    expect(L.visibleButtons(['play', 'pause', 'next'], true)).toEqual(['pause', 'next'])
    expect(L.visibleButtons(['play', 'pause', 'previous', 'next'], false)).toEqual(['previous', 'play', 'next'])
    expect(L.visibleButtons(['previous', 'play', 'next'], true)).toEqual(['previous', 'play', 'next'])
    expect(L.visibleButtons(['seek'], true)).toEqual([])
    expect(L.visibleButtons(null, true)).toEqual([])
  })
})

describe('stateOf', () => {
  const companion = (paired: number) => ({ protocol: 2, extensions: { paired, connected: 0 } })

  it('shows a track whatever else is said', async () => {
    const L = await loadLogic()
    expect(L.stateOf({ linked: true, track: track() }, null)).toBe('track')
  })

  it('says nothing is playing once a browser has linked', async () => {
    const L = await loadLogic()
    expect(L.stateOf({ linked: true, track: null }, companion(1))).toBe('nothing')
  })

  it('tells an unpaired Mac to install the extension, and a paired one that its browser is away', async () => {
    const L = await loadLogic()
    expect(L.stateOf({ linked: false, track: null }, companion(0))).toBe('unpaired')
    expect(L.stateOf({ linked: false, track: null }, companion(1))).toBe('offline')
  })

  it('waits for both snapshots before saying anything', async () => {
    const L = await loadLogic()
    expect(L.stateOf(null, companion(1))).toBe('loading')
    expect(L.stateOf({ linked: false, track: null }, null)).toBe('loading')
  })
})

describe('coverOf', () => {
  it('shows the cover only when it is the track\'s', async () => {
    const L = await loadLogic()
    const art = 'data:image/png;base64,AAAA'
    expect(L.coverOf(track(), { key: 'k1', artwork: art })).toBe(art)
    // The previous track's cover, still published: never shown on the new one.
    expect(L.coverOf(track({ coverKey: 'k2' }), { key: 'k1', artwork: art })).toBeNull()
    expect(L.coverOf(track(), { key: 'k1', artwork: null })).toBeNull()
    expect(L.coverOf(track({ coverKey: null }), { key: null, artwork: art })).toBeNull()
    expect(L.coverOf(track(), { key: 'k1', artwork: 'https://img.example.com/a.png' })).toBeNull()
    expect(L.coverOf(null, { key: 'k1', artwork: art })).toBeNull()
  })
})

describe('seekTo', () => {
  it('turns a tapped fraction into seconds, when the site seeks and the duration is known', async () => {
    const L = await loadLogic()
    expect(L.seekTo(track(), 0.25)).toBe(50)
    expect(L.seekTo(track(), 1.4)).toBe(200)
    expect(L.seekTo(track(), -1)).toBe(0)
    expect(L.seekTo(track({ actions: ['play', 'pause'] }), 0.5)).toBeNull()
    expect(L.seekTo(track({ duration: null }), 0.5)).toBeNull()
    expect(L.seekTo(track({ duration: 0 }), 0.5)).toBeNull()
  })
})

describe('onMac', () => {
  it('is this Mac over plain http, a paired device over https', async () => {
    const L = await loadLogic()
    expect(L.onMac({ protocol: 'http:' })).toBe(true)
    expect(L.onMac({ protocol: 'https:' })).toBe(false)
  })
})
