import { createHmac } from 'node:crypto'
import { isIP } from 'node:net'
import { z } from 'zod'
import { isWellFormedToken } from '../http/access.js'
import { hostAddresses } from '../widgets/webrtc.js'

/**
 * 2: the socket opens with `challenge`/`proof` before `hello` (the server proves it holds the
 * extension's record before the token is sent). A version 1 extension says hello first and is
 * refused with 1008, which it shows as "update needed".
 */
export const PROTOCOL = 2

/** What the proof's HMAC signs, before the extension's nonce. */
export const PROOF_LABEL = 'fremkit-companion-proof-v1|'

/** 32 random bytes in base64url, unpadded: exactly 43 characters. */
const NONCE_RE = /^[A-Za-z0-9_-]{43}$/

/**
 * The server's answer to a `challenge`: base64url(HMAC-SHA256(key, PROOF_LABEL + nonce)), where
 * the key is the 32 raw bytes of sha256(token), the digest the device store keeps (in hex). The
 * extension recomputes the same key from its token (companion/lib/proof.js), so a server that
 * answers right holds this extension's record, and only then does the token leave the browser.
 */
export function proofMac(key: Buffer, nonce: string): string {
  return createHmac('sha256', key).update(PROOF_LABEL + nonce, 'utf8').digest('base64url')
}

/** The origin of a Chrome extension: its id is 32 letters from a to p. */
export const EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/

/**
 * Fremkit Companion's id, fixed by the `key` in companion/manifest.json: the Web Store listing's,
 * and an unpacked copy of companion/ gets the same one.
 */
export const COMPANION_EXTENSION_ID = 'lnckeodobpbbmfbdlpnegjpchgkehdlk'

/** Extra ids a developer allows (a copy with another `key`), comma-separated. */
export const EXTENSION_IDS_ENV = 'FREMKIT_COMPANION_EXTENSION_IDS'

const EXTENSION_ID_RE = /^[a-p]{32}$/

/**
 * The extension origins the companion routes and socket answer: Companion's, plus the ids listed in
 * `FREMKIT_COMPANION_EXTENSION_IDS`. Any other extension is refused before it can ask to pair, so
 * one from the store that is not Companion cannot hold the pairing slot or put a request on the
 * Edge. `ignored`: the entries that are not extension ids, for the caller to log.
 */
export function companionOrigins(env: NodeJS.ProcessEnv = process.env): { origins: ReadonlySet<string>; ignored: string[] } {
  const ids = new Set([COMPANION_EXTENSION_ID])
  const ignored: string[] = []
  for (const raw of (env[EXTENSION_IDS_ENV] ?? '').split(',')) {
    const id = raw.trim()
    if (id === '') continue
    if (EXTENSION_ID_RE.test(id)) ids.add(id)
    else ignored.push(id)
  }
  return { origins: new Set([...ids].map((id) => `chrome-extension://${id}`)), ignored }
}

/** The first characters of an extension origin's id, to tell two extensions apart at a glance. */
export function shortExtensionId(origin: string): string {
  return origin.slice('chrome-extension://'.length, 'chrome-extension://'.length + 6)
}

export const MAX_MESSAGE_BYTES = 65_536
export const MAX_SDP = 32_000

const MAX_TITLE = 300
/** A week: longer than any video, short enough to keep a bogus value off the screen. */
const MAX_SECONDS = 604_800

/**
 * Loopback, a `.local` name, or one of `own`, this Mac's addresses. A host candidate is one of its
 * machine's own addresses by construction, and both ends of a share are on this Mac, so an address
 * of another host on the network is never a candidate either side should be given.
 */
function isLocalAddress(address: string, own: ReadonlySet<string>): boolean {
  // mDNS names are what browsers put in a host candidate to hide the real address; the kiosk's
  // answer carries one.
  if (address.endsWith('.local') && address.length > '.local'.length) return /^[a-z0-9.-]+$/i.test(address)
  // A link-local IPv6 address may name its interface: fe80::1%en0.
  const bare = address.split('%')[0].toLowerCase()
  const family = isIP(bare)
  if (family === 4) return bare.startsWith('127.') || own.has(bare)
  if (family === 6) return bare === '::1' || own.has(bare)
  return false
}

/**
 * True when an SDP names nothing beyond this Mac: it starts with `v=0`, fits `MAX_SDP`, and every
 * candidate is of type `host` on loopback, on a `.local` name or on one of this Mac's own addresses
 * (`own`, read from its interfaces at each call: a DHCP lease or a VPN moves them). The offer is the
 * only thing that tells the kiosk where to connect, so a server-reflexive or relay candidate, or
 * another machine's address, is refused rather than relayed: a linked extension cannot make the
 * kiosk probe the network.
 */
export function isLocalSdp(sdp: string, own: Iterable<string> = hostAddresses()): boolean {
  if (sdp.length > MAX_SDP || !sdp.startsWith('v=0')) return false
  const mine = new Set([...own].map((a) => a.toLowerCase()))
  for (const line of sdp.split(/\r?\n/)) {
    if (!line.startsWith('a=candidate:')) continue
    // a=candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> ...
    const fields = line.split(/\s+/)
    if (fields[6] !== 'typ' || fields[7] !== 'host' || !isLocalAddress(fields[4] ?? '', mine)) return false
  }
  return true
}

const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i

/**
 * A bare hostname, as `new URL(...).hostname` gives it: no scheme, port or path. IPv6 hostnames
 * (which the URL API wraps in brackets) are refused: a video page on a bare IPv6 address is not
 * worth the extra grammar.
 */
const HostSchema = z.string().regex(HOSTNAME_RE)

const SecondsSchema = z.number().min(0).max(MAX_SECONDS)

export const MetaSchema = z.strictObject({
  title: z.string().max(MAX_TITLE),
  host: HostSchema,
  currentTime: SecondsSchema,
  duration: SecondsSchema,
  paused: z.boolean(),
  muted: z.boolean(),
  volume: z.number().min(0).max(1),
})
export type TabMeta = z.infer<typeof MetaSchema>

const Id = z.uuid()
/**
 * An offer's text, bounded. Whether it names only this Mac is the session's call (`isLocalSdp`): a
 * candidate it refuses costs that one receiver its video, with `tab.refused` (reason `offer`, and
 * the receiver), rather than closing the socket, which the extension would reconnect and offer again.
 */
const Sdp = z.string().max(MAX_SDP)
const Token = z.string().refine(isWellFormedToken, 'not a token')

/** The extension's modules. */
export const FREMPLAY_MODULE = 'fremplay'
export const FREMDEV_MODULE = 'fremdev'
/** Fremmusic: a browser music tab's now-playing (`music.state`), driven from the Edge (`music.command`). */
export const FREMMUSIC_MODULE = 'fremmusic'
/** Fremdev can answer `dev.report.ask`; announced only while Fremdev is on. */
export const FREMDEV_REPORT_MODULE = 'fremdev.report'

/** Fremdev reports a dev server's compile error overlay as a `build` entry. */
export const FREMDEV_BUILD_MODULE = 'fremdev.build'

/** Fremdev opens an entry's file in the editor through the dev server's own endpoint (`dev.open.ask`). */
export const FREMDEV_OPEN_MODULE = 'fremdev.open'

/** Fremdev reloads a tab, with or without its cache (`dev.reload`). */
export const FREMDEV_RELOAD_MODULE = 'fremdev.reload'

/** Fremdev reports a tab's slow requests (`slow` entries) and its requests in flight (`inFlight`). */
export const FREMDEV_SLOW_MODULE = 'fremdev.slow'

/** Fremdev reports a tab's performance values (`perf`) and a load's regression (`perf` entries). */
export const FREMDEV_PERF_MODULE = 'fremdev.perf'

/**
 * Fremdev copies a dev tab's screenshot to the Mac's clipboard on ⌃⇧S (`POST /companion/dev/shot`,
 * shot.ts): the route answers only an install that listed it.
 */
export const FREMDEV_SHOT_MODULE = 'fremdev.shot'

/** The largest JPEG the shot route takes: 2 MiB, which the extension fits the capture into. */
export const SHOT_MAX_BYTES = 2_097_152

/**
 * Fremdev tells the Edge that a shot reached the clipboard (`dev.shot`, with a thumbnail), and the
 * widget shows it on the tab's row for a few seconds. Taken only from an install that listed it, and
 * sent only to a server whose `ready` says `modules.shotView`.
 */
export const FREMDEV_SHOTVIEW_MODULE = 'fremdev.shotview'

/** The longest thumbnail `dev.shot` carries, its `data:` prefix included (THUMB_MAX_CHARS in the extension). */
export const SHOT_THUMB_MAX = 40_000

/**
 * A thumbnail: a JPEG (`/9j/` is the base64 of FF D8 FF) as a `data:` URL of whole base64 quads,
 * nothing else; the widget paints it as an <img>. Linear: no nested quantifier can backtrack.
 */
export const SHOT_THUMB_RE = /^data:image\/jpeg;base64,\/9j\/(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/**
 * The Fremdev modules a control on the Edge depends on (`features` in the snapshot): an install
 * that lists one is shown that control. Each feature's task appends its module name here.
 */
export const FREMDEV_FEATURES: readonly string[] = [
  FREMDEV_BUILD_MODULE,
  FREMDEV_OPEN_MODULE,
  FREMDEV_RELOAD_MODULE,
  FREMDEV_SLOW_MODULE,
  FREMDEV_PERF_MODULE,
  FREMDEV_SHOT_MODULE,
  FREMDEV_SHOTVIEW_MODULE,
]

/**
 * The names of the modules an extension runs. Unknown names pass, so a newer extension with a module
 * this server has never heard of still connects. 16: the cockpit lists 10, and room is left so a
 * newer extension's list does not cost the install its whole list through hello's `.catch`.
 */
const ModulesSchema = z.array(z.string().min(1).max(32)).max(16)

/** At most this many dev tabs in one `dev.tabs`. */
export const MAX_DEV_TABS = 32
/** The longest error text or request path a dev tab row carries. */
export const MAX_DEV_TEXT = 300
/** The highest line or column a build entry carries. */
const MAX_DEV_POS = 10_000_000
const Pos = z.number().int().min(1).max(MAX_DEV_POS)

const MAX_COUNT = 1_000_000
const Count = z.number().int().min(0).max(MAX_COUNT)
const Stamp = z.number().finite().min(0)

/**
 * A tab's errors or requests: counts, `open` being the ones not resolved since the last load or
 * hot update, `seen` the open ones the user marked seen on the Edge.
 */
function tally<T extends z.ZodType>(last: T) {
  return z
    .strictObject({ total: Count, open: Count, seen: Count, last: last.nullable() })
    .refine((t) => t.open <= t.total, { message: 'open above total' })
    .refine((t) => t.seen <= t.open, { message: 'seen above open' })
}

/** The longest bug report text a `dev.report` carries. */
export const REPORT_MAX = 48_000

/** The entries a dev tab's history carries, newest first. */
export const MAX_DEV_HISTORY = 20
/** A request's method, from a closed list: anything else reads `OTHER`. */
export const DEV_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'OTHER'] as const

/**
 * Common to every history entry: `id` its own, unique within the tab for the tab's life (the
 * extension counts up, wrapping to 1 after the last; a merge keeps it), `n` the times it came back
 * to back, `at` the last of them, `state` `open`, `seen` (marked on the Edge) or `resolved` (the
 * page reloaded or updated since).
 */
const entry = {
  id: z.number().int().min(1).max(2_147_483_647),
  n: z.number().int().min(1).max(MAX_COUNT),
  at: Stamp,
  state: z.enum(['open', 'seen', 'resolved']),
}

const TabId = z.number().int().min(0).max(2_147_483_647)

/** The dev servers Fremdev tells apart. */
export const DEV_SERVERS = ['vite', 'next', 'webpack'] as const

/** A load or LCP time, in ms: up to ten minutes. */
const PerfMs = z.number().int().min(0).max(600_000)

/**
 * A tab's performance values, from its current document (companion/fremdev/perf.js): each one
 * optional. `cls` is the cumulative layout shift, `longTasks` the tasks of 50 ms or more since the
 * page started, `heapMb` the JS heap where Chrome tells it (coarse, shown dimmed, never judged).
 */
const DevPerfSchema = z.strictObject({
  load: PerfMs.optional(),
  lcp: PerfMs.optional(),
  cls: z.number().min(0).max(100).optional(),
  longTasks: z.number().int().min(0).max(100_000).optional(),
  heapMb: z.number().int().min(0).max(65_536).optional(),
})

/**
 * A tab's last errors and failed requests, without stacks; `limited` the errors the relay only
 * counted; `build` the dev server's compile errors (fremdev/build.js), counted among the errors;
 * `slow` the requests that succeeded in a second or more, counted in no tally; `perf` a load's
 * performance regression, counted among the requests (orange, never red).
 */
const DevHistorySchema = z
  .array(
    z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('error'),
        text: z.string().max(MAX_DEV_TEXT),
        /** Where it was thrown: `path:line:col`, or `host/path:line:col` for another origin. */
        origin: z.string().max(MAX_DEV_TEXT).nullable(),
        ...entry,
      }),
      z.strictObject({
        kind: z.literal('request'),
        method: z.enum(DEV_METHODS),
        path: z.string().max(MAX_DEV_TEXT).regex(/^\/[^?#]*$/),
        status: z.number().int().min(0).max(599),
        ...entry,
      }),
      z.strictObject({ kind: z.literal('limited'), ...entry }),
      z.strictObject({
        kind: z.literal('build'),
        /** The dev server's compile error, as its overlay says it, a home folder written `~/`. */
        text: z.string().max(MAX_DEV_TEXT),
        /** The file the overlay names (an absolute path under Vite, `./src/…` otherwise), `~/` for a home folder. */
        file: z.string().max(MAX_DEV_TEXT).nullable(),
        line: Pos.nullable(),
        col: Pos.nullable(),
        ...entry,
      }),
      z.strictObject({
        kind: z.literal('slow'),
        method: z.enum(DEV_METHODS),
        // A path alone, as a request entry's.
        path: z.string().max(MAX_DEV_TEXT).regex(/^\/[^?#]*$/),
        /** How long it took, the latest when folded: 1 s (slow) to an hour. */
        ms: z.number().int().min(1000).max(3_600_000),
        ...entry,
      }),
      z.strictObject({
        kind: z.literal('perf'),
        /** What regressed: the load, the LCP (both in ms) or the CLS. */
        metric: z.enum(['load', 'lcp', 'cls']),
        value: z.number().min(0).max(600_000),
        /** How many times slower than the median of the previous loads; null for a "poor" Web Vital. */
        ratio: z.number().min(1).max(1000).nullable(),
        ...entry,
      }),
    ]),
  )
  .max(MAX_DEV_HISTORY)

export const DevTabSchema = z.strictObject({
  tabId: TabId,
  /** The tab's title, or its host:port. */
  app: z.string().max(120),
  /** host:port, as the URL gives it: `_` included, a URL's host may carry one (`my_app.localhost`). */
  host: z.string().regex(/^[a-z0-9._\-[\]:]{1,260}$/i),
  errors: tally(z.strictObject({ text: z.string().max(MAX_DEV_TEXT), at: Stamp })),
  requests: tally(
    z.strictObject({
      // A path alone: a query or fragment can carry a token.
      path: z.string().max(MAX_DEV_TEXT).regex(/^\/[^?#]*$/),
      /** 0: the request failed before any answer. */
      status: z.number().int().min(0).max(599),
      at: Stamp,
    }),
  ),
  /**
   * No published Companion sends a row without it: 0.1.x has no Fremdev at all. The default only
   * lets a development build from before the history connect, its rows reading as an empty one.
   */
  history: DevHistorySchema.default([]),
  /**
   * The dev server that served the page, told by its script tags (companion/fremdev/kind.js); null
   * until it is known, or for another one. The kind alone: the base path stays in the extension.
   */
  devServer: z.enum(DEV_SERVERS).nullable().default(null),
  /** The tab's requests started and not finished (one pending over 30 s no longer counts), capped. */
  inFlight: z.number().int().min(0).max(999).default(0),
  /** The current document's performance values; `{}` until one is known, or from an older install. */
  perf: DevPerfSchema.default({}),
  server: z.enum(['up', 'down']),
  /** Milliseconds since the epoch of the tab's last event. */
  activity: Stamp,
})
export type DevTab = z.infer<typeof DevTabSchema>

/** What a music tab's page lets the Edge do (companion/lib/music.js `MUSIC_ACTIONS`). */
export const MUSIC_ACTIONS = ['play', 'pause', 'previous', 'next', 'seek'] as const
export type MusicAction = (typeof MUSIC_ACTIONS)[number]

/** The longest title, artist or album, in characters (code points), as the extension clips them. */
export const MUSIC_MAX_TEXT = 256
/** The longest `https:` artwork URL. */
export const MUSIC_MAX_HTTPS_ARTWORK = 2048
/**
 * The longest `data:` artwork, its prefix included: a page's own image, passed through as is. The
 * socket caps a message at 64 KiB, so this stays well under it with the rest of the track.
 */
export const MUSIC_MAX_DATA_ARTWORK = 48_000

/**
 * A text the extension clipped to `MUSIC_MAX_TEXT` code points: an emoji is two UTF-16 units, so
 * `.max()` alone (which counts units) would refuse a title the extension sent as within bounds.
 */
const MusicText = z
  .string()
  .max(MUSIC_MAX_TEXT * 2)
  .refine((s) => Array.from(s).length <= MUSIC_MAX_TEXT, { message: 'too long' })

/** A raster image as whole base64: no SVG (it can carry script), nothing that is not base64. Linear. */
const DATA_ARTWORK_RE = /^data:image\/(?:jpeg|png|webp|gif|avif);base64,[A-Za-z0-9+/]*={0,2}$/

/** An `https:` URL, or a page's own raster image as a `data:` URL; anything else is refused. */
const MusicArtwork = z.union([
  z
    .string()
    .max(MUSIC_MAX_HTTPS_ARTWORK)
    .refine((s) => {
      if (!s.startsWith('https://')) return false
      try {
        return new URL(s).protocol === 'https:'
      } catch {
        return false
      }
    }, { message: 'not an https URL' }),
  z.string().max(MUSIC_MAX_DATA_ARTWORK).regex(DATA_ARTWORK_RE),
])

/** Seconds into or of a track; null when the page does not say (a live stream, no position state). */
const MusicSeconds = z.number().finite().min(0).nullable()

/**
 * The track the extension shows on the Edge: the one tab it chose (companion/lib/music.js
 * `chooseShown`), `startedAt` when its current stretch of playback began, `readAt` when its
 * position was read (ms since the epoch), `rate` its playback rate, `actions` what its page handles.
 */
export const MusicTrackSchema = z.strictObject({
  tabId: TabId,
  startedAt: Stamp,
  host: z.string().max(253),
  title: MusicText,
  artist: MusicText,
  album: MusicText,
  artwork: MusicArtwork.nullable(),
  playing: z.boolean(),
  position: MusicSeconds,
  duration: MusicSeconds,
  rate: z.number().gt(0).max(16),
  readAt: Stamp,
  actions: z.array(z.enum(MUSIC_ACTIONS)).max(MUSIC_ACTIONS.length),
})
export type MusicTrack = z.infer<typeof MusicTrackSchema>

export const ExtensionMessageSchema = z.discriminatedUnion('type', [
  // The first message of a socket: which record to prove, and the nonce to prove it on.
  z.strictObject({ type: z.literal('challenge'), deviceId: Id, nonce: z.string().regex(NONCE_RE) }),
  // The one message that is not strict: a newer extension may say more in its hello (it already
  // lists its `modules`) and must still connect. Unknown keys are stripped, not refused.
  z.object({
    type: z.literal('hello'),
    token: Token,
    installId: Id,
    // Any integer: the server answers a version it does not speak with `tab.refused`.
    protocol: z.number().int(),
    // A list it cannot read (a newer extension's ninth module, a longer name) still connects:
    // the install is then not Fremdev-capable, and Fremplay works as before.
    modules: ModulesSchema.optional().catch(undefined),
    session: z.strictObject({ sessionId: Id, meta: MetaSchema }).optional(),
  }),
  z.strictObject({ type: z.literal('tab.started'), sessionId: Id, meta: MetaSchema }),
  z.strictObject({ type: z.literal('tab.meta'), sessionId: Id, meta: MetaSchema }),
  z.strictObject({ type: z.literal('tab.offer'), sessionId: Id, receiverId: Id, sdp: Sdp }),
  z.strictObject({ type: z.literal('tab.stopped'), sessionId: Id }),
  // The modules the extension runs now, said again when the user switches one on or off.
  z.strictObject({ type: z.literal('modules'), modules: ModulesSchema }),
  // The dev tabs' whole state, replacing the last: a tab missing from it is gone.
  z.strictObject({ type: z.literal('dev.tabs'), tabs: z.array(DevTabSchema).max(MAX_DEV_TABS) }),
  // Keeps the extension's service worker awake while a dev tab is open.
  z.strictObject({ type: z.literal('ping') }),
  // Fremmusic: the track the Edge shows now, replacing the last; null when there is none.
  z.strictObject({ type: z.literal('music.state'), track: MusicTrackSchema.nullable() }),
  // The answer to a `dev.report.ask`: the tab's bug report, as plain text.
  z.strictObject({ type: z.literal('dev.report'), id: Id, tabId: TabId, text: z.string().max(REPORT_MAX) }),
  // The answer to a `dev.open.ask`: whether the dev server answered the open-in-editor request.
  z.strictObject({ type: z.literal('dev.open.done'), id: Id, tabId: TabId, ok: z.boolean() }),
  // A shot of the tab reached the clipboard: its thumbnail (null when none fitted), and whether the
  // user asked for the capture sound.
  z.strictObject({
    type: z.literal('dev.shot'),
    tabId: TabId,
    thumb: z.string().max(SHOT_THUMB_MAX).regex(SHOT_THUMB_RE).nullable(),
    sound: z.boolean(),
  }),
])
export type ExtensionMessage = z.infer<typeof ExtensionMessageSchema>

export const ControlSchema = z
  .strictObject({
    action: z.enum(['toggle', 'seek', 'volume', 'mute', 'stop', 'show']),
    delta: z.union([z.literal(-10), z.literal(10)]).optional(),
    value: z.number().min(0).max(1).optional(),
  })
  .refine((c) => c.action !== 'seek' || c.delta !== undefined, { message: 'seek needs a delta' })
  .refine((c) => c.action !== 'volume' || c.value !== undefined, { message: 'volume needs a value' })
export type Control = z.infer<typeof ControlSchema>

/** What the server sends the extension. It is built here, never parsed, so it is a plain type. */
export type ServerMessage =
  | { type: 'proof'; mac: string }
  /**
   * `modules`: which of the extension's modules this server has switched on. `fremplay` is always
   * on since the companion left the experimental features, and kept because an extension released
   * before then reads it. `fremdev` (`labs.fremdev`) is present only on a server that speaks
   * Fremdev, and the extension sends no Fremdev message to a server that leaves it out.
   * `shotView`: this server takes `dev.shot`; an extension sends none to one that does not say so.
   * `fremmusic`: this server takes `music.state` (always, no switch); an extension sends none to one
   * that leaves it out.
   */
  | { type: 'ready'; protocol: number; modules?: { fremplay: boolean; fremdev?: boolean; shotView?: boolean; fremmusic?: boolean } }
  | { type: 'tab.accepted'; sessionId: string }
  | { type: 'tab.refused'; sessionId: string; reason: 'noWidget' | 'protocol' }
  /** One receiver's offer named more than this Mac: that receiver gets no video, the share goes on. */
  | { type: 'tab.refused'; sessionId: string; reason: 'offer'; receiverId: string }
  | { type: 'tab.view'; receiverId: string }
  | { type: 'tab.answer'; receiverId: string; sdp: string }
  | ({ type: 'tab.control' } & Control)
  | { type: 'tab.detach'; receiverId: string }
  | { type: 'tab.stop' }
  | { type: 'revoked' }
  /** The Edge asks the tab to come to the front. */
  | { type: 'dev.focus'; tabId: number }
  /** The Edge marks the tab's open errors and requests seen. */
  | { type: 'dev.clear'; tabId: number }
  /** The Edge reloads the tab, skipping the browser's cache when `bypassCache`. */
  | { type: 'dev.reload'; tabId: number; bypassCache: boolean }
  /** The Edge asks for the tab's bug report (with stacks or not), answered by a `dev.report` with this `id`. */
  | { type: 'dev.report.ask'; id: string; tabId: number; stack: boolean }
  /**
   * The Edge asks to open the entry's file in the editor; the extension builds the URL from the tab's
   * own origin and its own copy of the entry, and answers a `dev.open.done` with this `id`.
   */
  | { type: 'dev.open.ask'; id: string; tabId: number; entryId: number }
  /**
   * The Edge drives the shown music tab: one of its page's actions, `seek` with `position` in
   * seconds, or `focus` to bring the tab to the front.
   */
  | { type: 'music.command'; tabId: number; action: MusicAction | 'focus'; position?: number }

/** The JSON of a message within the size limit; undefined when over it or not JSON. */
function readJson(raw: string): unknown {
  if (Buffer.byteLength(raw, 'utf8') > MAX_MESSAGE_BYTES) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

/** Null when the text is over the size limit, is not JSON, or is not one of the messages. */
export function parseExtensionMessage(raw: string): ExtensionMessage | null {
  const json = readJson(raw)
  if (json === undefined) return null
  const parsed = ExtensionMessageSchema.safeParse(json)
  return parsed.success ? parsed.data : null
}

/** Fremdev's messages: after hello, one that fails its schema costs itself, never the socket. */
const DEV_MESSAGE_TYPES: ReadonlySet<unknown> = new Set(['dev.tabs', 'modules', 'ping', 'dev.report', 'dev.open.done', 'dev.shot'])

/** Fremmusic's messages: likewise, a `music.state` that fails its schema is dropped whole, the socket kept. */
export const MUSIC_MESSAGE_TYPES: ReadonlySet<string> = new Set(['music.state'])

/** A `dev.tabs` whose rows are judged one by one. */
const DevTabsEnvelope = z.strictObject({ type: z.literal('dev.tabs'), tabs: z.array(z.unknown()).max(MAX_DEV_TABS) })

/**
 * What a message after hello comes to. `msg` null: a Fremdev or Fremmusic message that did not
 * parse, dropped whole. `dropped`: how many dev rows (or messages) were left out, for a debug line
 * that carries none of their content. Null, as with `parseExtensionMessage`: the socket is refused.
 *
 * Fremdev's and Fremmusic's messages never cost the socket: it also carries Fremplay's share, and a
 * row or a track the server cannot read (an extension newer than it, a page's garbage, or a bound
 * one side has wrong) would otherwise close it, and the extension reconnect and send the same one
 * again. A `music.state` carries one track, so the message is the unit dropped. Every other message
 * stays strict.
 */
export function parseAfterHello(raw: string): { msg: ExtensionMessage | null; dropped: number } | null {
  const json = readJson(raw)
  if (json === undefined) return null
  const parsed = ExtensionMessageSchema.safeParse(json)
  if (parsed.success) return { msg: parsed.data, dropped: 0 }
  const type = typeof json === 'object' && json !== null ? (json as { type?: unknown }).type : undefined
  if (!DEV_MESSAGE_TYPES.has(type) && !MUSIC_MESSAGE_TYPES.has(type as string)) return null
  if (type !== 'dev.tabs') return { msg: null, dropped: 1 }
  const envelope = DevTabsEnvelope.safeParse(json)
  if (!envelope.success) return { msg: null, dropped: 1 }
  const tabs: DevTab[] = []
  for (const row of envelope.data.tabs) {
    const tab = DevTabSchema.safeParse(row)
    if (tab.success) tabs.push(tab.data)
  }
  return { msg: { type: 'dev.tabs', tabs }, dropped: envelope.data.tabs.length - tabs.length }
}
