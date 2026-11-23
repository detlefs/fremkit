/**
 * Fremmusic, the extension's third module: each linked browser says which music tab it shows
 * (`music.state`), the dashboard shows one of them on `companion:music`, and the widget's taps go
 * back as `music.command` to the browser that owns it.
 *
 * The cover travels apart, on `companion:music:cover`: a tab reports its position about once a
 * second, and a cover is up to 1.4 MB as a `data:` URL, so it is published only when the shown
 * cover changes or comes in. The track names its cover by `coverKey`; the widget matches the two.
 *
 * Both channels are in the `companion` family: what keeps `companion` local and built-in-only
 * keeps these too. Pure like the session: it speaks through `send` and the change callbacks, and
 * the session hands it the hellos, states and departures of sockets it already authenticated.
 */

import { createHash } from 'node:crypto'
import { z } from 'zod'
import { INSTANCE_ID_MAX, type Config } from '../config/schema.js'
import { tr, type MessageKey } from '../i18n.js'
import type { CommandContext, Provider } from '../providers/types.js'
import type { ArtworkCache } from './artwork.js'
import { MUSIC_ACTIONS, type MusicAction, type MusicTrack, type ServerMessage } from './protocol.js'
import type { CompanionMusicHandler } from './session.js'

export const COMPANION_MUSIC_CHANNEL = 'companion:music'
export const COMPANION_MUSIC_COVER_CHANNEL = 'companion:music:cover'

/**
 * Each channel is published at most once per this many ms (4 per second), the latest state on
 * the trailing edge. A tab reports its position at most once a second, so this only bites when
 * several browsers or a flooding sender talk at once.
 */
export const MUSIC_PUBLISH_MS = 250

/** A safety net only: every change is pushed through a refresh. */
export const COMPANION_MUSIC_INTERVAL_MS = 30_000

export type MusicCommandAction = MusicAction | 'focus'

export type ShownTrack = Omit<MusicTrack, 'artwork'> & {
  /** The install that owns the tab: the widget sends it back with each command. */
  deviceId: string
  /** Names the track's cover on `companion:music:cover`; null when the page declares none. */
  coverKey: string | null
}

export type MusicSnapshot = {
  /** An install has connected since this server started. */
  linked: boolean
  track: ShownTrack | null
}

export type MusicCover = {
  /** The shown track's `coverKey`, null when nothing with a cover is shown. */
  key: string | null
  /** That cover as a `data:` URL; null until it is fetched, or when it failed. */
  artwork: string | null
}

/** A cover's name: a hash of its URL, so the same cover keeps its key from one track to the next. */
export function coverKeyOf(url: string): string {
  return createHash('sha256').update(url).digest('hex').slice(0, 32)
}

/** Calls `fire` now, or on the trailing edge of `MUSIC_PUBLISH_MS` since the last call (dev.ts's limiter). */
class Limiter {
  private publishedAt = -Infinity
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly now: () => number, private readonly fire: () => void) {}

  run(): void {
    // Already due: that publish reads the state when it fires, so it carries this one.
    if (this.timer !== null) return
    const wait = this.publishedAt + MUSIC_PUBLISH_MS - this.now()
    if (wait <= 0) {
      this.publishedAt = this.now()
      return this.fire()
    }
    this.timer = setTimeout(() => {
      this.timer = null
      this.publishedAt = this.now()
      this.fire()
    }, wait)
    this.timer.unref?.()
  }

  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
  }
}

export interface CompanionMusicOptions {
  now?: () => number
  send: (deviceId: string, msg: ServerMessage) => void
  /** `companion:music` changed. */
  changed: () => void
  /** `companion:music:cover` changed: another cover is shown, or the shown one came in. */
  coverChanged?: () => void
  artwork: ArtworkCache
}

export class CompanionMusic implements CompanionMusicHandler {
  private readonly send: (deviceId: string, msg: ServerMessage) => void
  private readonly artwork: ArtworkCache
  /** The connected installs and the track each shows, null for none. */
  private readonly installs = new Map<string, MusicTrack | null>()
  private linked = false
  private readonly track: Limiter
  private readonly cover: Limiter
  /** The cover state last handed to `cover`: its key, and whether it had come in. */
  private coverSeen = 'none'
  /** The cover last asked of the cache: only the shown track's is ever fetched. */
  private coverWanted: string | null = null

  constructor(opts: CompanionMusicOptions) {
    const now = opts.now ?? Date.now
    this.send = opts.send
    this.artwork = opts.artwork
    this.track = new Limiter(now, opts.changed)
    this.cover = new Limiter(now, opts.coverChanged ?? (() => {}))
  }

  /** An install said hello: it may send states from now on. Runs again on each hello. */
  connect(deviceId: string): void {
    const first = !this.linked
    this.linked = true
    if (!this.installs.has(deviceId)) this.installs.set(deviceId, null)
    if (first) this.track.run()
  }

  /** The install's shown track, replacing its last; null when it shows none. */
  onState(deviceId: string, track: MusicTrack | null): void {
    // Only a connected install is heard: a state after `forget` is from a socket that is gone.
    if (!this.installs.has(deviceId)) return
    this.installs.set(deviceId, track)
    this.track.run()
    this.checkCover()
  }

  /** The install went: its track leaves, and the next most recent one (or none) shows. Idempotent. */
  forget(deviceId: string): void {
    if (!this.installs.has(deviceId)) return
    const had = this.installs.get(deviceId) !== null
    this.installs.delete(deviceId)
    if (!had) return
    this.track.run()
    this.checkCover()
  }

  /**
   * Sends `action` to the shown tab's install. False, and nothing sent, unless `deviceId` and
   * `tabId` name the track shown now: a tap made on a track that has since changed is never
   * redirected to another tab.
   */
  command(deviceId: string, tabId: number, action: MusicCommandAction, position?: number): boolean {
    const shown = this.shown()
    if (!shown || shown.deviceId !== deviceId || shown.track.tabId !== tabId) return false
    const msg: ServerMessage = action === 'seek' && position !== undefined
      ? { type: 'music.command', tabId, action, position }
      : { type: 'music.command', tabId, action }
    this.send(deviceId, msg)
    return true
  }

  snapshot(): MusicSnapshot {
    const shown = this.shown()
    if (!shown) return { linked: this.linked, track: null }
    const { track: { artwork, ...rest }, deviceId } = shown
    return { linked: this.linked, track: { ...rest, deviceId, coverKey: artwork ? coverKeyOf(artwork) : null } }
  }

  coverSnapshot(): MusicCover {
    const url = this.shown()?.track.artwork
    if (!url) return { key: null, artwork: null }
    return { key: coverKeyOf(url), artwork: this.artwork.get(url) }
  }

  /** Stops the trailing publishes, if any is due. */
  dispose(): void {
    this.track.dispose()
    this.cover.dispose()
  }

  /** The most recently started track across installs; on a tie, the lower device id. */
  private shown(): { deviceId: string; track: MusicTrack } | null {
    let best: { deviceId: string; track: MusicTrack } | null = null
    for (const [deviceId, track] of this.installs) {
      if (!track) continue
      if (!best || track.startedAt > best.track.startedAt || (track.startedAt === best.track.startedAt && deviceId < best.deviceId)) {
        best = { deviceId, track }
      }
    }
    return best
  }

  /**
   * Fetches the shown cover, and only that one: a page's other artwork, or another install's, never
   * reaches the network. Publishes the cover channel when the shown cover is another one, or has
   * just come in.
   */
  private checkCover(): void {
    const url = this.shown()?.track.artwork ?? null
    // Pinned first: the cache drops a queued fetch that is no longer the pinned cover.
    this.artwork.pin(url)
    if (url !== this.coverWanted) {
      this.coverWanted = url
      if (url) void this.artwork.want(url, () => this.checkCover())
    }
    const { key, artwork } = this.coverSnapshot()
    const seen = key === null ? 'none' : `${key}:${artwork === null ? 'waiting' : 'in'}`
    if (seen === this.coverSeen) return
    this.coverSeen = seen
    this.cover.run()
  }
}

const MusicCommandSchema = z.strictObject({
  deviceId: z.uuid(),
  tabId: z.number().int().min(0).max(2_147_483_647),
  // The host stamps it on every widget command; required here like on `companion:dev`.
  instanceId: z.string().min(1).max(INSTANCE_ID_MAX),
})

const SeekCommandSchema = MusicCommandSchema.extend({ position: z.number().finite().min(0) })

type Result = { ok: true } | { ok: false; error: string }

/** A night road, drawn: the demo's cover, inline so a demo fetches nothing. */
const DEMO_ARTWORK = `data:image/svg+xml;base64,${Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">' +
    '<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1b1f3a"/><stop offset="1" stop-color="#d9b36a"/></linearGradient></defs>' +
    '<rect width="120" height="120" fill="url(#s)"/>' +
    '<circle cx="84" cy="34" r="12" fill="#f4e7c5"/>' +
    '<path d="M0 92 L120 80 L120 120 L0 120 Z" fill="#0b0d10"/>' +
    '<path d="M58 120 L64 84 L66 84 L64 120 Z" fill="#d9b36a"/>' +
    '</svg>',
).toString('base64')}`

const DEMO_DEVICE = '00000000-0000-4000-8000-000000000001'
const DEMO_COVER_KEY = coverKeyOf(DEMO_ARTWORK)
const DEMO_POSITION = 72
const DEMO_DURATION = 214

/**
 * The demo's fixed track (docs/demo-mode.md): 72 s in when the provider is made, then playing on
 * from there like a real tab, so a widget that interpolates from `readAt` never jumps back at a
 * poll. It loops at the end of the track.
 */
function demoSnapshot(start: number, now: number): MusicSnapshot {
  const position = (DEMO_POSITION + Math.max(0, now - start) / 1000) % DEMO_DURATION
  return {
    linked: true,
    track: {
      deviceId: DEMO_DEVICE,
      tabId: 1,
      startedAt: start,
      host: 'music.example.com',
      title: 'Night Drive',
      artist: 'Example Artist',
      album: 'Demo Album',
      coverKey: DEMO_COVER_KEY,
      playing: true,
      position,
      duration: DEMO_DURATION,
      rate: 1,
      readAt: now,
      actions: [...MUSIC_ACTIONS],
    },
  }
}

export interface MusicProviderOptions {
  music: CompanionMusic
  /** A demo shows a fixed track and does nothing on a command. */
  demo?: boolean
  /** For the locale of an error; English and French alike without it. */
  config?: () => Pick<Config, 'locale'>
  now?: () => number
}

/**
 * The `companion:music` channel. Its commands act in a browser on this Mac and are this Mac's
 * only, like Fremplay's and Fremdev's: a paired iPad neither sees nor drives the music tab.
 */
export function createMusicProvider(opts: MusicProviderOptions): Provider<MusicSnapshot> {
  const { music, demo = false } = opts
  const now = opts.now ?? Date.now
  const demoStart = now()
  const locale = () => opts.config?.().locale

  function parse<S extends z.ZodType>(payload: unknown, schema: S): z.infer<S> {
    const parsed = schema.safeParse(payload)
    if (!parsed.success) throw new Error(tr(locale(), 'provider.invalidPayload'))
    return parsed.data
  }

  /** Fails closed: no context, or a paired device, is not this Mac. */
  function guard(ctx: CommandContext | undefined): void {
    if (ctx?.loopback !== true) throw new Error(tr(locale(), 'provider.localOnly'))
  }

  const failed = (key: MessageKey): Result => ({ ok: false, error: tr(locale(), key) })

  function run(action: Exclude<MusicCommandAction, 'seek'>) {
    return async (payload: unknown, ctx?: CommandContext): Promise<Result> => {
      guard(ctx)
      const { deviceId, tabId } = parse(payload, MusicCommandSchema)
      if (demo) return { ok: true }
      return music.command(deviceId, tabId, action) ? { ok: true } : failed('companion.musicGone')
    }
  }

  return {
    channel: COMPANION_MUSIC_CHANNEL,
    intervalMs: COMPANION_MUSIC_INTERVAL_MS,
    async poll() {
      return demo ? demoSnapshot(demoStart, now()) : music.snapshot()
    },
    commands: {
      play: run('play'),
      pause: run('pause'),
      previous: run('previous'),
      next: run('next'),
      /** Brings the tab forward in its browser, and the browser's window to the front. */
      focus: run('focus'),
      /** Moves the shown track to `position` seconds. */
      async seek(payload: unknown, ctx?: CommandContext): Promise<Result> {
        guard(ctx)
        const { deviceId, tabId, position } = parse(payload, SeekCommandSchema)
        if (demo) return { ok: true }
        return music.command(deviceId, tabId, 'seek', position) ? { ok: true } : failed('companion.musicGone')
      },
    },
  }
}

/** The `companion:music:cover` channel: the shown cover, published only when it changes. No commands. */
export function createMusicCoverProvider(opts: { music: CompanionMusic; demo?: boolean }): Provider<MusicCover> {
  const { music, demo = false } = opts
  return {
    channel: COMPANION_MUSIC_COVER_CHANNEL,
    intervalMs: COMPANION_MUSIC_INTERVAL_MS,
    async poll() {
      return demo ? { key: DEMO_COVER_KEY, artwork: DEMO_ARTWORK } : music.coverSnapshot()
    },
  }
}
