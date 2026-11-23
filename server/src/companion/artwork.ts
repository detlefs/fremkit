/**
 * Fremmusic's cover: the one network request the module makes.
 *
 * A widget's CSP allows `data:` images and no other host, so the server fetches the `https:`
 * artwork a music page declared, once while it stays among the last `ARTWORK_LRU` URLs, and hands
 * it on as a `data:` URL. The request goes to the address the page gave, through `publicFetch`
 * (a name that resolves to a private address is never connected to), with every hop's host also
 * judged by `resolvesToPrivate` for the address literals `publicFetch` never looks up. Raster types only,
 * capped in size and time; a failure is kept as null for as long as the URL stays in the cache, so
 * a broken cover is asked once, not at every state the page sends.
 */

import { resolvesToPrivate } from '../net/private.js'
import { publicFetch, type PublicFetch } from '../net/pinned.js'
import { readCapped } from '../net/readCapped.js'
import { USER_AGENT } from '../version.js'

/** The largest cover fetched: a cover is a few hundred KB at most. */
export const ARTWORK_MAX_BYTES = 1_048_576
/** The whole fetch, redirects and body included. */
export const ARTWORK_TIMEOUT_MS = 5_000
/** How many URLs the cache holds, covers and failures alike. */
export const ARTWORK_LRU = 16
/**
 * How many covers are fetched at once. A page that rotates its artwork URL faster than a fetch
 * answers queues the rest, and a queued cover that is no longer pinned (shown) is dropped unfetched.
 */
export const ARTWORK_CONCURRENCY = 2
/** One hop for the site's own canonicalisation, a couple more for a CDN. */
const MAX_REDIRECTS = 3
const ARTWORK_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'])
const USER_AGENT_HEADER = `Mozilla/5.0 (compatible; ${USER_AGENT})`
const ACCEPT = 'image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9'

export interface ArtworkCache {
  /** The cover for `url` as a `data:` URL: `url` itself when it is one, null until fetched or when it failed. */
  get(url: string): string | null
  /**
   * Fetches `url` unless it is cached, in flight or a `data:` URL; `onReady` runs once a cover is
   * cached. At most `ARTWORK_CONCURRENCY` fetches run at once: past that, `url` waits its turn, and
   * is dropped unfetched when it is not the pinned URL by then. The promise settles (never
   * rejects) once `get(url)` gives its final answer, or once the want is dropped.
   */
  want(url: string, onReady?: () => void): Promise<void>
  /**
   * Keeps `url` from being evicted (null: nothing pinned). The shown track's cover is pinned, so
   * other covers wanted meanwhile never push it out and a later poll never loses it. A waiting
   * want for any other URL is dropped.
   */
  pin(url: string | null): void
}

export interface ArtworkCacheOptions {
  /** `publicFetch` unless a test or a demo says. */
  fetch?: PublicFetch
  /**
   * Whether a host is private; `resolvesToPrivate` unless a test or a demo says. Needed on top of
   * `publicFetch`: its guarded lookup judges names only, and an address literal (`https://10.0.0.1/`,
   * `https://[::1]/`) is connected to without a lookup, so it would reach the LAN unjudged.
   */
  isPrivate?: (host: string) => Promise<boolean>
}

class ArtworkRefused extends Error {}

/** A wanted URL: whoever waits for its cover, and a promise settled once it is fetched or dropped. */
type Want = { waiting: Array<() => void>; done: Promise<void>; settle: () => void }

function newWant(): Want {
  let settle: () => void = () => {}
  const done = new Promise<void>((resolve) => { settle = resolve })
  return { waiting: [], done, settle }
}

export function createArtworkCache(opts: ArtworkCacheOptions = {}): ArtworkCache {
  const fetchImpl = opts.fetch ?? publicFetch
  const isPrivate = opts.isPrivate ?? ((host: string) => resolvesToPrivate(host))
  /** Settled URLs, oldest first: a cover, or null for a failure. */
  const cache = new Map<string, string | null>()
  /** URLs being fetched: whoever is waiting for them, and when they settle. */
  const inFlight = new Map<string, Want>()
  /** URLs waiting for a free fetch, oldest first. */
  const queued = new Map<string, Want>()
  let pinned: string | null = null

  function remember(url: string, value: string | null): void {
    cache.delete(url)
    cache.set(url, value)
    while (cache.size > ARTWORK_LRU) {
      // The oldest that is not the pinned one: with ARTWORK_LRU ≥ 2 there always is one.
      for (const key of cache.keys()) {
        if (key === pinned) continue
        cache.delete(key)
        break
      }
    }
  }

  function launch(url: string, entry: Want): void {
    inFlight.set(url, entry)
    void fetchCover(url, fetchImpl, isPrivate).then(
      (cover) => cover,
      () => null,
    ).then((cover) => {
      inFlight.delete(url)
      remember(url, cover)
      if (cover !== null) {
        for (const onReady of entry.waiting) {
          try { onReady() } catch { /* one listener's failure is not the cache's */ }
        }
      }
      entry.settle()
      pump()
    })
  }

  /** Starts the waiting wants as fetches free up; one no longer pinned is dropped unfetched. */
  function pump(): void {
    for (const [url, entry] of queued) {
      if (inFlight.size >= ARTWORK_CONCURRENCY) return
      queued.delete(url)
      if (url === pinned) launch(url, entry)
      else entry.settle()
    }
  }

  return {
    get(url) {
      if (url.startsWith('data:')) return url
      const value = cache.get(url)
      if (value === undefined) return null
      // A hit is a use: it moves to the young end.
      remember(url, value)
      return value
    },
    want(url, onReady) {
      if (url.startsWith('data:') || cache.has(url)) return Promise.resolve()
      let entry = inFlight.get(url) ?? queued.get(url)
      if (!entry) {
        entry = newWant()
        if (inFlight.size < ARTWORK_CONCURRENCY) launch(url, entry)
        else queued.set(url, entry)
      }
      if (onReady) entry.waiting.push(onReady)
      return entry.done
    },
    pin(url) {
      pinned = url
      for (const [waiting, entry] of queued) {
        if (waiting === url) continue
        queued.delete(waiting)
        entry.settle()
      }
    },
  }
}

/** The cover at `url` as a `data:` URL, or a rejection. Never takes longer than `ARTWORK_TIMEOUT_MS`. */
async function fetchCover(url: string, fetchImpl: PublicFetch, isPrivate: (host: string) => Promise<boolean>): Promise<string> {
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  // A fetch that ignores its signal still loses the race.
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort()
      reject(new ArtworkRefused('timeout'))
    }, ARTWORK_TIMEOUT_MS)
    timer.unref?.()
  })
  try {
    return await Promise.race([download(url, fetchImpl, isPrivate, abort.signal), deadline])
  } finally {
    clearTimeout(timer)
    abort.abort()
  }
}

async function download(url: string, fetchImpl: PublicFetch, isPrivate: (host: string) => Promise<boolean>, signal: AbortSignal): Promise<string> {
  const res = await request(url, fetchImpl, isPrivate, signal)
  try {
    if (!res.ok) throw new ArtworkRefused('status')
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if (!ARTWORK_TYPES.has(type)) throw new ArtworkRefused('type')
    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > ARTWORK_MAX_BYTES) throw new ArtworkRefused('tooLarge')
    const body = await readCapped(res, ARTWORK_MAX_BYTES, (code) => new ArtworkRefused(code))
    if (body.length === 0) throw new ArtworkRefused('empty')
    return `data:${type};base64,${body.toString('base64')}`
  } finally {
    void res.body?.cancel().catch(() => {})
  }
}

/** One GET, following at most `MAX_REDIRECTS` hops, every one of them https, each host judged first. */
async function request(url: string, fetchImpl: PublicFetch, isPrivate: (host: string) => Promise<boolean>, signal: AbortSignal): Promise<Response> {
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let parsed: URL
    try { parsed = new URL(current) } catch { throw new ArtworkRefused('url') }
    if (parsed.protocol !== 'https:') throw new ArtworkRefused('scheme')
    // Credentials would travel to whoever answers.
    if (parsed.username || parsed.password) throw new ArtworkRefused('credentials')
    if (await isPrivate(parsed.hostname)) throw new ArtworkRefused('private')
    const res = await fetchImpl(current, {
      redirect: 'manual',
      signal,
      // No cookie, no referrer: the request says nothing of the page or the user.
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { 'user-agent': USER_AGENT_HEADER, accept: ACCEPT },
    })
    if (![301, 302, 303, 307, 308].includes(res.status)) return res
    const location = res.headers.get('location')
    void res.body?.cancel().catch(() => {})
    if (!location) throw new ArtworkRefused('redirect')
    try { current = new URL(location, current).toString() } catch { throw new ArtworkRefused('redirect') }
  }
  throw new ArtworkRefused('redirects')
}
