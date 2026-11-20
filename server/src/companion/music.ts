/**
 * Fremmusic, the extension's third module: each linked browser says which music tab it shows
 * (`music.state`), the dashboard shows one of them on `companion:music`, and the widget's taps go
 * back as `music.command` to the browser that owns it.
 *
 * Its own channel in the `companion` family, like `companion:dev`: what keeps `companion` local
 * and built-in-only keeps this too. Pure like the session: it speaks through `send` and `changed`,
 * and the session hands it the hellos, states and departures of sockets it already authenticated.
 */

import { z } from 'zod'
import { INSTANCE_ID_MAX, type Config } from '../config/schema.js'
import { tr, type MessageKey } from '../i18n.js'
import type { CommandContext, Provider } from '../providers/types.js'
import type { ArtworkCache } from './artwork.js'
import { MUSIC_ACTIONS, type MusicAction, type MusicTrack, type ServerMessage } from './protocol.js'
import type { CompanionMusicHandler } from './session.js'

export const COMPANION_MUSIC_CHANNEL = 'companion:music'

/**
 * The snapshot is published at most once per this many ms (4 per second), the latest state on
 * the trailing edge. A tab reports its position at most once a second, so this only bites when
 * several browsers or a flooding sender talk at once.
 */
export const MUSIC_PUBLISH_MS = 250

/** A safety net only: every change is pushed through a refresh. */
export const COMPANION_MUSIC_INTERVAL_MS = 30_000

export type MusicCommandAction = MusicAction | 'focus'

export type ShownTrack = MusicTrack & {
  /** The install that owns the tab: the widget sends it back with each command. */
  deviceId: string
  /** The cover as a `data:` URL, or null (none, not fetched yet, or failed). */
  artwork: string | null
}

export type MusicSnapshot = {
  /** An install has connected since this server started. */
  linked: boolean
  track: ShownTrack | null
}

export interface CompanionMusicOptions {
  now?: () => number
  send: (deviceId: string, msg: ServerMessage) => void
  changed: () => void
  artwork: ArtworkCache
}

export class CompanionMusic implements CompanionMusicHandler {
  private readonly now: () => number
  private readonly send: (deviceId: string, msg: ServerMessage) => void
  private readonly changed: () => void
  private readonly artwork: ArtworkCache
  /** The connected installs and the track each shows, null for none. */
  private readonly installs = new Map<string, MusicTrack | null>()
  private linked = false
  private publishedAt = -Infinity
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(opts: CompanionMusicOptions) {
    this.now = opts.now ?? Date.now
    this.send = opts.send
    this.changed = opts.changed
    this.artwork = opts.artwork
  }

  /** An install said hello: it may send states from now on. Runs again on each hello. */
  connect(deviceId: string): void {
    const first = !this.linked
    this.linked = true
    if (!this.installs.has(deviceId)) this.installs.set(deviceId, null)
    if (first) this.publish()
  }

  /** The install's shown track, replacing its last; null when it shows none. */
  onState(deviceId: string, track: MusicTrack | null): void {
    // Only a connected install is heard: a state after `forget` is from a socket that is gone.
    if (!this.installs.has(deviceId)) return
    this.installs.set(deviceId, track)
    if (track?.artwork) this.artwork.want(track.artwork, () => this.coverReady(deviceId, track.artwork!))
    this.publish()
  }

  /** The install went: its track leaves, and the next most recent one (or none) shows. Idempotent. */
  forget(deviceId: string): void {
    if (!this.installs.has(deviceId)) return
    const had = this.installs.get(deviceId) !== null
    this.installs.delete(deviceId)
    if (had) this.publish()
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
    const { track, deviceId } = shown
    return {
      linked: this.linked,
      track: { ...track, deviceId, artwork: track.artwork ? this.artwork.get(track.artwork) : null },
    }
  }

  /** Stops the trailing publish, if one is due. */
  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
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

  /** A cover came in: published only if that install still shows a track with that cover. */
  private coverReady(deviceId: string, url: string): void {
    if (this.installs.get(deviceId)?.artwork !== url) return
    this.publish()
  }

  /** Publishes now, or on the trailing edge of `MUSIC_PUBLISH_MS` (dev.ts's limiter, for one snapshot). */
  private publish(): void {
    // Already due: that publish reads the state when it fires, so it carries this one.
    if (this.timer !== null) return
    const wait = this.publishedAt + MUSIC_PUBLISH_MS - this.now()
    if (wait <= 0) {
      this.publishedAt = this.now()
      return this.changed()
    }
    this.timer = setTimeout(() => {
      this.timer = null
      this.publishedAt = this.now()
      this.changed()
    }, wait)
    this.timer.unref?.()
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

/** The demo's fixed track (docs/demo-mode.md): the same at every capture, so a preview is stable. */
function demoSnapshot(): MusicSnapshot {
  return {
    linked: true,
    track: {
      deviceId: DEMO_DEVICE,
      tabId: 1,
      startedAt: 0,
      host: 'music.example.com',
      title: 'Night Drive',
      artist: 'Example Artist',
      album: 'Demo Album',
      artwork: DEMO_ARTWORK,
      playing: true,
      position: 72,
      duration: 214,
      rate: 1,
      readAt: Date.now(),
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
}

/**
 * The `companion:music` channel. Its commands act in a browser on this Mac and are this Mac's
 * only, like Fremplay's and Fremdev's: a paired iPad neither sees nor drives the music tab.
 */
export function createMusicProvider(opts: MusicProviderOptions): Provider<MusicSnapshot> {
  const { music, demo = false } = opts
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
      return demo ? demoSnapshot() : music.snapshot()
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
