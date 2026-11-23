import { afterEach, describe, expect, it, vi } from 'vitest'
import { ARTWORK_CONCURRENCY, ARTWORK_LRU, ARTWORK_MAX_BYTES, ARTWORK_TIMEOUT_MS, createArtworkCache } from '../src/companion/artwork.js'
import { PrivateAddressError, type PublicFetch } from '../src/net/pinned.js'

const URL_A = 'https://img.example.com/a.jpg'
const PUBLIC = async () => false

function image(bytes: number | Uint8Array, type = 'image/jpeg', headers: Record<string, string> = {}): Response {
  const body = Buffer.from(typeof bytes === 'number' ? new Uint8Array(bytes).fill(1) : bytes)
  return new Response(body, { status: 200, headers: { 'content-type': type, ...headers } })
}

/** What `get` answers once `want` has settled, whichever way. */
async function settle(cache: ReturnType<typeof createArtworkCache>, url: string): Promise<string | null> {
  await cache.want(url)
  return cache.get(url)
}

afterEach(() => { vi.useRealTimers() })

describe('createArtworkCache', () => {
  it('turns a fetched image into a data: URL', async () => {
    const fetch = vi.fn<PublicFetch>(async () => image(new Uint8Array([1, 2, 3]), 'image/png; charset=binary'))
    const cache = createArtworkCache({ fetch, isPrivate: PUBLIC })
    expect(cache.get(URL_A)).toBeNull()
    expect(await settle(cache, URL_A)).toBe('data:image/png;base64,AQID')
    expect(fetch).toHaveBeenCalledWith(URL_A, expect.objectContaining({ redirect: 'manual' }))
  })

  it('returns a data: URL as is and fetches nothing', () => {
    const fetch = vi.fn<PublicFetch>()
    const cache = createArtworkCache({ fetch, isPrivate: PUBLIC })
    const data = 'data:image/png;base64,iVBORw0KGgo='
    void cache.want(data, () => {})
    expect(cache.get(data)).toBe(data)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('fetches a URL once, however often it is wanted', async () => {
    const fetch = vi.fn<PublicFetch>(async () => image(4))
    const cache = createArtworkCache({ fetch, isPrivate: PUBLIC })
    const calls = vi.fn()
    const first = cache.want(URL_A, calls)
    const second = cache.want(URL_A, calls)
    await Promise.all([first, second])
    expect(calls).toHaveBeenCalledTimes(2)
    await cache.want(URL_A, calls)
    expect(calls).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('refuses a body over ARTWORK_MAX_BYTES, declared or not', async () => {
    expect(ARTWORK_MAX_BYTES).toBe(1_048_576)
    const big = vi.fn<PublicFetch>(async () => image(2 * 1024 * 1024))
    expect(await settle(createArtworkCache({ fetch: big, isPrivate: PUBLIC }), URL_A)).toBeNull()
    const declared = vi.fn<PublicFetch>(async () => image(4, 'image/jpeg', { 'content-length': String(2 * 1024 * 1024) }))
    expect(await settle(createArtworkCache({ fetch: declared, isPrivate: PUBLIC }), URL_A)).toBeNull()
  })

  it('refuses what is not a raster image', async () => {
    for (const type of ['text/html', 'image/svg+xml', 'application/octet-stream', '']) {
      const fetch = vi.fn<PublicFetch>(async () => image(4, type))
      expect(await settle(createArtworkCache({ fetch, isPrivate: PUBLIC }), URL_A)).toBeNull()
    }
  })

  it('refuses a private address, whether the lookup or the connection says so', async () => {
    const refused = vi.fn<PublicFetch>(async () => { throw new TypeError('fetch failed', { cause: new PrivateAddressError() }) })
    expect(await settle(createArtworkCache({ fetch: refused, isPrivate: PUBLIC }), URL_A)).toBeNull()
    const fetch = vi.fn<PublicFetch>(async () => image(4))
    expect(await settle(createArtworkCache({ fetch, isPrivate: async () => true }), URL_A)).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('refuses a non-https URL, and one with credentials', async () => {
    const fetch = vi.fn<PublicFetch>(async () => image(4))
    const cache = createArtworkCache({ fetch, isPrivate: PUBLIC })
    expect(await settle(cache, 'http://img.example.com/a.jpg')).toBeNull()
    expect(await settle(cache, 'https://user:pw@img.example.com/a.jpg')).toBeNull()
    expect(await settle(cache, 'javascript:alert(1)')).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('follows up to three https redirects, never to http, never a fourth', async () => {
    const hop = (to: string) => new Response(null, { status: 302, headers: { location: to } })
    const three = vi.fn<PublicFetch>()
      .mockResolvedValueOnce(hop('/b.jpg'))
      .mockResolvedValueOnce(hop('https://cdn.example.com/c.jpg'))
      .mockResolvedValueOnce(hop('/d.jpg'))
      .mockResolvedValueOnce(image(new Uint8Array([1, 2, 3])))
    expect(await settle(createArtworkCache({ fetch: three, isPrivate: PUBLIC }), URL_A)).toBe('data:image/jpeg;base64,AQID')
    expect(three).toHaveBeenLastCalledWith('https://cdn.example.com/d.jpg', expect.anything())

    const four = vi.fn<PublicFetch>(async () => hop('/again.jpg'))
    expect(await settle(createArtworkCache({ fetch: four, isPrivate: PUBLIC }), URL_A)).toBeNull()
    expect(four).toHaveBeenCalledTimes(4)

    const downgrade = vi.fn<PublicFetch>().mockResolvedValueOnce(hop('http://img.example.com/b.jpg'))
    expect(await settle(createArtworkCache({ fetch: downgrade, isPrivate: PUBLIC }), URL_A)).toBeNull()
    expect(downgrade).toHaveBeenCalledTimes(1)
  })

  it('checks every hop’s host for a private address', async () => {
    const isPrivate = vi.fn(async (host: string) => host === 'inside.example.com')
    const fetch = vi.fn<PublicFetch>().mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://inside.example.com/x.jpg' } }))
    expect(await settle(createArtworkCache({ fetch, isPrivate }), URL_A)).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(isPrivate).toHaveBeenCalledWith('inside.example.com')
  })

  it('gives up after ARTWORK_TIMEOUT_MS, even on a fetch that never answers', async () => {
    vi.useFakeTimers()
    expect(ARTWORK_TIMEOUT_MS).toBe(5_000)
    const fetch = vi.fn<PublicFetch>(() => new Promise<Response>(() => {}))
    const cache = createArtworkCache({ fetch, isPrivate: PUBLIC })
    const ready = vi.fn()
    cache.want(URL_A, ready)
    await vi.advanceTimersByTimeAsync(ARTWORK_TIMEOUT_MS + 10)
    expect(ready).not.toHaveBeenCalled()
    expect(cache.get(URL_A)).toBeNull()
    // The failure is kept: wanting it again does not fetch again.
    cache.want(URL_A, ready)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('aborts the request itself on timeout', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    const fetch = vi.fn<PublicFetch>((_u, init) => { signal = init?.signal ?? undefined; return new Promise<Response>(() => {}) })
    createArtworkCache({ fetch, isPrivate: PUBLIC }).want(URL_A, () => {})
    await vi.advanceTimersByTimeAsync(ARTWORK_TIMEOUT_MS + 10)
    expect(signal?.aborted).toBe(true)
  })

  it('keeps the last ARTWORK_LRU URLs', async () => {
    expect(ARTWORK_LRU).toBe(16)
    const fetch = vi.fn<PublicFetch>(async () => image(new Uint8Array([1])))
    const cache = createArtworkCache({ fetch, isPrivate: PUBLIC })
    for (let i = 0; i <= ARTWORK_LRU; i++) await settle(cache, `https://img.example.com/${i}.jpg`)
    expect(cache.get('https://img.example.com/0.jpg')).toBeNull()
    expect(cache.get(`https://img.example.com/${ARTWORK_LRU}.jpg`)).toBe('data:image/jpeg;base64,AQ==')
    // The oldest left: wanted again, it is fetched again.
    await settle(cache, 'https://img.example.com/0.jpg')
    expect(fetch).toHaveBeenCalledTimes(ARTWORK_LRU + 2)
  })

  it('never evicts the pinned URL, and evicts it again once unpinned', async () => {
    const fetch = vi.fn<PublicFetch>(async () => image(new Uint8Array([1])))
    const cache = createArtworkCache({ fetch, isPrivate: PUBLIC })
    await cache.want(URL_A)
    cache.pin(URL_A)
    for (let i = 0; i < 2 * ARTWORK_LRU; i++) await cache.want(`https://img.example.com/${i}.jpg`)
    expect(cache.get(URL_A)).toBe('data:image/jpeg;base64,AQ==')
    cache.pin(null)
    for (let i = 0; i < ARTWORK_LRU; i++) await cache.want(`https://img.example.com/more-${i}.jpg`)
    expect(cache.get(URL_A)).toBeNull()
  })

  it('runs ARTWORK_CONCURRENCY fetches at once, starts the pinned one next, and drops a waiting one no longer pinned', async () => {
    expect(ARTWORK_CONCURRENCY).toBe(2)
    const open: Array<() => void> = []
    const fetch = vi.fn<PublicFetch>(() => new Promise<Response>((resolve) => open.push(() => resolve(image(new Uint8Array([1]))))))
    const cache = createArtworkCache({ fetch, isPrivate: PUBLIC })
    const url = (i: number) => `https://img.example.com/${i}.jpg`
    void cache.want(url(0))
    void cache.want(url(1))
    cache.pin(url(2))
    const third = cache.want(url(2))
    const fourth = cache.want(url(3))
    await new Promise((r) => setTimeout(r, 0))
    expect(fetch.mock.calls.map(([u]) => u)).toEqual([url(0), url(1)])
    // Another cover pinned: the waiting one it replaced is dropped and settles, unfetched.
    cache.pin(url(3))
    await third
    expect(cache.get(url(2))).toBeNull()
    // A fetch done: the pinned one starts.
    open.shift()!()
    await new Promise((r) => setTimeout(r, 0))
    expect(fetch.mock.calls.map(([u]) => u)).toEqual([url(0), url(1), url(3)])
    while (open.length > 0) open.shift()!()
    await fourth
    expect(cache.get(url(3))).toBe('data:image/jpeg;base64,AQ==')
    // Wanted again once shown again, it is fetched then.
    cache.pin(url(2))
    void cache.want(url(2))
    await new Promise((r) => setTimeout(r, 0))
    expect(fetch.mock.calls.map(([u]) => u)).toEqual([url(0), url(1), url(3), url(2)])
  })

  it('a failed fetch is kept as null, not retried', async () => {
    const fetch = vi.fn<PublicFetch>(async () => new Response('', { status: 404 }))
    const cache = createArtworkCache({ fetch, isPrivate: PUBLIC })
    expect(await settle(cache, URL_A)).toBeNull()
    expect(await settle(cache, URL_A)).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
