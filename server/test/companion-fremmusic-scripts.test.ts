import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error plain JS module outside server/, no declarations
import { normalizeTrack } from '../../companion/lib/music.js'

// fremmusic/hook.js and fremmusic/relay.js are classic content scripts (no import): they are run
// here in a sandbox of fakes, as companion-fremdev-scripts.test.ts does for Fremdev's.

const ROOT = join(import.meta.dirname, '..', '..', 'companion')
const source = (path: string) => readFileSync(join(ROOT, path), 'utf8')
/** Read once: a test breaks the realm's arrays around `inject()`, and reading a file may iterate. */
const HOOK = source('fremmusic/hook.js')
const EVENT = '__fremkit_fremmusic__'
const CMD = '__fremkit_fremmusic_cmd__'
const KNOWN_ACTIONS = ['play', 'pause', 'previoustrack', 'nexttrack', 'seekto', 'seekbackward', 'seekforward', 'stop']

type Listener = (e: unknown) => void

class FakeCustomEvent {
  type: string
  detail: unknown
  constructor(type: string, init: { detail?: unknown }) {
    this.type = type
    this.detail = init.detail
  }
}

/** A fresh MediaSession class per page, its fields prototype accessors like the browser's. */
function makeMediaSession() {
  const calls = { setActionHandler: 0, setPositionState: 0, metadata: 0, playbackState: 0 }
  class FakeMediaSession {
    #metadata: unknown = null
    #state = 'none'
    handlers = new Map<string, unknown>()
    position: unknown = undefined
    get metadata() {
      return this.#metadata
    }
    set metadata(v: unknown) {
      calls.metadata++
      this.#metadata = v
    }
    get playbackState() {
      return this.#state
    }
    set playbackState(v: string) {
      calls.playbackState++
      if (['none', 'paused', 'playing'].includes(v)) this.#state = v
    }
    setActionHandler(action: string, fn: unknown) {
      calls.setActionHandler++
      if (!KNOWN_ACTIONS.includes(action)) throw new TypeError(`unknown action ${action}`)
      this.handlers.set(action, fn)
    }
    setPositionState(state?: unknown) {
      calls.setPositionState++
      this.position = state
    }
  }
  return { session: new FakeMediaSession(), calls }
}

type Media = {
  tagName: string
  isConnected: boolean
  paused: boolean
  ended: boolean
  currentTime: number
  duration: number
  playbackRate: number
  play: ReturnType<typeof vi.fn>
  pause: ReturnType<typeof vi.fn>
}
const media = (over: Partial<Media> = {}): Media => ({
  tagName: 'AUDIO',
  isConnected: true,
  paused: true,
  ended: false,
  currentTime: 0,
  duration: 200,
  playbackRate: 1,
  play: vi.fn(),
  pause: vi.fn(),
  ...over,
})

/** A page: one document, one media session, the hook injected by `inject()` (call it again to inject twice). */
function makePage({ metadata, playbackState, elements = [], top = true }: { metadata?: unknown; playbackState?: string; elements?: Media[]; top?: boolean } = {}) {
  let clock = 1_000_000
  const timers: Array<{ at: number; fn: () => void }> = []
  const listeners: Record<string, Listener[]> = {}
  const dispatched: Array<{ type: string; detail: unknown }> = []
  const document = {
    addEventListener: (type: string, fn: Listener) => void (listeners[type] ??= []).push(fn),
    querySelectorAll: (sel: string) => (sel.includes('audio') && sel.includes('video') ? elements : []),
  }
  const fire = (type: string, e: unknown) => {
    for (const fn of listeners[type] ?? []) fn(e)
  }
  const EventTarget = {
    prototype: {
      dispatchEvent(this: unknown, e: FakeCustomEvent) {
        if (this !== document) throw new Error('dispatched elsewhere')
        dispatched.push({ type: e.type, detail: e.detail })
        fire(e.type, { type: e.type, detail: e.detail })
        return true
      },
      addEventListener(this: { addEventListener: (type: string, fn: Listener, capture?: boolean) => void }, type: string, fn: Listener, capture?: boolean) {
        this.addEventListener(type, fn, capture)
      },
    },
  }
  /** The page's media element class: what `new Audio()` makes, in the document or not. */
  class HTMLMediaElement {
    tagName = 'AUDIO'
    isConnected = false
    paused = true
    ended = false
    currentTime = 0
    duration = 120
    playbackRate = 1
    own: Record<string, Listener[]> = {}
    pauses = 0
    /** An autoplay the browser refuses: play() rejects and the element stays paused. */
    blocked = false
    addEventListener(type: string, fn: Listener) {
      ;(this.own[type] ??= []).push(fn)
    }
    play() {
      if (this.blocked) return Promise.reject(new Error('NotAllowedError'))
      this.paused = false
      return Promise.resolve()
    }
    pause() {
      this.pauses++
      this.paused = true
    }
    /** The browser firing one of its events, at the element only (it is not in the document). */
    fire(type: string) {
      for (const fn of this.own[type] ?? []) fn({ type, target: this })
    }
  }
  const nativePlay = HTMLMediaElement.prototype.play
  const { session, calls } = makeMediaSession()
  if (metadata !== undefined) session.metadata = metadata
  if (playbackState !== undefined) session.playbackState = playbackState
  const navigator = { mediaSession: session }
  // The frame's window: its own top, or a frame inside another page.
  const window: { top?: unknown } = {}
  window.top = top ? window : {}
  const Date = { now: () => clock }
  const setTimeout = (fn: () => void, ms: number) => void timers.push({ at: clock + (ms ?? 0), fn })
  const inject = (target: unknown = EventTarget) =>
    new Function('navigator', 'document', 'EventTarget', 'CustomEvent', 'Date', 'setTimeout', 'HTMLMediaElement', 'window', HOOK)(
      navigator, document, target, FakeCustomEvent, Date, setTimeout, HTMLMediaElement, window,
    )
  /** Moves the clock, running the timers that fall due on the way. */
  const advance = (ms: number) => {
    const until = clock + ms
    for (;;) {
      timers.sort((a, b) => a.at - b.at)
      const next = timers[0]
      if (!next || next.at > until) break
      timers.shift()
      clock = next.at
      next.fn()
    }
    clock = until
  }
  const reports = () => dispatched.filter((d) => d.type === EVENT).map((d) => JSON.parse(d.detail as string))
  const command = (detail: unknown) => {
    const e = new FakeCustomEvent(CMD, { detail: typeof detail === 'string' ? detail : JSON.stringify(detail) })
    EventTarget.prototype.dispatchEvent.call(document, e)
  }
  const mediaEvent = (type: string, target: Media) => fire(type, { type, target })
  return { session, calls, document, navigator, inject, HTMLMediaElement, nativePlay, advance, reports, command, mediaEvent, fire, listeners, dispatched, now: () => clock }
}

const track = { title: 'Song', artist: 'Band', album: 'Record', artwork: [{ src: 'https://img.example.com/a-96.jpg', sizes: '96x96' }] }

describe('fremmusic/hook.js', () => {
  it('reports metadata the page set before it was injected, at install, in the shape normalizeTrack reads', () => {
    const p = makePage({ metadata: track, playbackState: 'playing' })
    p.inject()
    const [r] = p.reports()
    expect(r).toMatchObject({ kind: 'media', title: 'Song', artist: 'Band', album: 'Record', artwork: 'https://img.example.com/a-96.jpg', playing: true })
    expect(r.readAt).toBe(p.now())
    expect(normalizeTrack(r, 'music.example.com')).toMatchObject({ title: 'Song', playing: true, artwork: 'https://img.example.com/a-96.jpg' })
  })

  it('sends nothing at install in a frame with no media', () => {
    const p = makePage({ top: false })
    p.inject()
    expect(p.reports()).toEqual([])
  })

  it('sends one empty report at install in a top frame with no media, which is no track', () => {
    const p = makePage()
    p.inject()
    const reports = p.reports()
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ kind: 'media', playing: false, actions: [] })
    expect(reports[0]).not.toHaveProperty('title')
    expect(normalizeTrack(reports[0], 'music.example.com')).toBeNull()
  })

  it("hooks a page that broke Array's iterator: the command listener and the first report, and no error reaches the page", () => {
    const p = makePage({ metadata: track, playbackState: 'playing' })
    const iterator = Object.getOwnPropertyDescriptor(Array.prototype, Symbol.iterator)!
    let thrown: unknown = null
    // The realm is shared with the test runner: broken around inject() only.
    Object.defineProperty(Array.prototype, Symbol.iterator, {
      ...iterator,
      value() {
        throw new Error('the page broke arrays')
      },
    })
    try {
      p.inject()
    } catch (e) {
      thrown = e
    } finally {
      Object.defineProperty(Array.prototype, Symbol.iterator, iterator)
    }
    expect(thrown).toBeNull()
    expect(p.reports()).toHaveLength(1)
    expect(p.reports()[0]).toMatchObject({ title: 'Song', playing: true, artwork: 'https://img.example.com/a-96.jpg' })
    expect(p.listeners[CMD]).toHaveLength(1)
    for (const type of ['play', 'pause', 'ended', 'seeked', 'playing']) expect(p.listeners[type], type).toHaveLength(1)
    const next = vi.fn()
    p.session.setActionHandler('nexttrack', next)
    p.command({ action: 'next' })
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('reports each metadata, playback state and handler change, calling the originals', () => {
    // A frame: no install report, so each report here is one change.
    const p = makePage({ top: false })
    p.inject()
    p.session.metadata = track
    p.session.playbackState = 'playing'
    const fn = vi.fn()
    p.session.setActionHandler('nexttrack', fn)
    expect(p.calls).toMatchObject({ metadata: 1, playbackState: 1, setActionHandler: 1 })
    expect(p.session.metadata).toBe(track)
    expect(p.session.playbackState).toBe('playing')
    expect(p.session.handlers.get('nexttrack')).toBe(fn)
    const reports = p.reports()
    expect(reports).toHaveLength(3)
    expect(reports[2]).toMatchObject({ title: 'Song', playing: true, actions: ['next'] })
  })

  it('wraps the page once when injected twice: one report per change', () => {
    const p = makePage({ metadata: track })
    p.inject()
    p.inject()
    expect(p.reports()).toHaveLength(1)
    p.session.playbackState = 'playing'
    p.session.setActionHandler('play', vi.fn())
    expect(p.reports()).toHaveLength(3)
    expect(p.calls).toMatchObject({ playbackState: 1, setActionHandler: 1 })
    const fn = vi.fn()
    p.session.setActionHandler('nexttrack', fn)
    p.command({ action: 'next' })
    expect(fn).toHaveBeenCalledTimes(1)
    // The flag: a symbol on the session, not enumerable.
    const flag = Object.getOwnPropertyDescriptor(p.session, Symbol.for('fremkit.fremmusic'))
    expect(flag).toMatchObject({ enumerable: false })
    expect(Object.keys(p.session)).not.toContain('fremkit.fremmusic')
  })

  it("maps previoustrack, nexttrack and seekto to previous, next and seek, and calls the page's handler", () => {
    const p = makePage({ metadata: track })
    p.inject()
    const prev = vi.fn()
    const next = vi.fn()
    const seek = vi.fn()
    p.session.setActionHandler('previoustrack', prev)
    p.session.setActionHandler('nexttrack', next)
    p.session.setActionHandler('seekto', seek)
    p.session.setActionHandler('stop', vi.fn())
    expect(p.reports().at(-1).actions).toEqual(['previous', 'next', 'seek'])
    p.command({ action: 'previous' })
    p.command({ action: 'next' })
    p.command({ action: 'seek', position: 42.5 })
    expect(prev).toHaveBeenCalledWith({ action: 'previoustrack' })
    expect(next).toHaveBeenCalledWith({ action: 'nexttrack' })
    expect(seek).toHaveBeenCalledWith({ action: 'seekto', seekTime: 42.5 })
    // A handler removed is no longer offered.
    p.session.setActionHandler('nexttrack', null)
    expect(p.reports().at(-1).actions).toEqual(['previous', 'seek'])
  })

  it('keeps no handler the browser refused, and the page still sees the error', () => {
    const p = makePage({ top: false })
    p.inject()
    expect(() => p.session.setActionHandler('skipad', vi.fn())).toThrow(TypeError)
    expect(p.reports()).toEqual([])
  })

  it("falls back to the page's media element without a handler: play, pause, seek; previous and next do nothing", () => {
    const el = media({ paused: true, currentTime: 10 })
    const p = makePage({ metadata: track, elements: [el] })
    p.inject()
    expect(p.reports()[0].actions).toEqual(['play', 'pause', 'seek'])
    p.command({ action: 'play' })
    expect(el.play).toHaveBeenCalledTimes(1)
    p.command({ action: 'pause' })
    expect(el.pause).toHaveBeenCalledTimes(1)
    p.command({ action: 'seek', position: 30 })
    expect(el.currentTime).toBe(30)
    p.command({ action: 'previous' })
    p.command({ action: 'next' })
    expect(el.play).toHaveBeenCalledTimes(1)
    expect(el.pause).toHaveBeenCalledTimes(1)
  })

  it('picks the playing element, else the one played last', () => {
    const a = media()
    const b = media()
    const p = makePage({ elements: [a, b] })
    p.inject()
    p.mediaEvent('playing', b)
    p.mediaEvent('pause', b)
    p.command({ action: 'play' })
    expect(b.play).toHaveBeenCalledTimes(1)
    expect(a.play).not.toHaveBeenCalled()
    a.paused = false
    p.command({ action: 'pause' })
    expect(a.pause).toHaveBeenCalledTimes(1)
    expect(b.pause).not.toHaveBeenCalled()
  })

  it('a handler wins over the element', () => {
    const el = media()
    const p = makePage({ elements: [el] })
    p.inject()
    const play = vi.fn()
    p.session.setActionHandler('play', play)
    p.command({ action: 'play' })
    expect(play).toHaveBeenCalledWith({ action: 'play' })
    expect(el.play).not.toHaveBeenCalled()
  })

  it('does nothing for a forged command it does not know, a bad position or a detail that is not JSON', () => {
    const el = media()
    const p = makePage({ elements: [el] })
    p.inject()
    const handlers = { stop: vi.fn(), seekto: vi.fn() }
    p.session.setActionHandler('stop', handlers.stop)
    for (const detail of [{ action: 'stop' }, { action: 'focus' }, { action: 'seek', position: -1 }, { action: 'seek', position: 'x' }, { action: 'seek' }, null, '{nope', 'play']) {
      expect(() => p.command(detail)).not.toThrow()
    }
    // A detail written by the page itself: 1e400 parses to Infinity, which is refused.
    p.command(`{"action":"seek","position":1e400}`)
    expect(handlers.stop).not.toHaveBeenCalled()
    expect(el.play).not.toHaveBeenCalled()
    expect(el.pause).not.toHaveBeenCalled()
    expect(el.currentTime).toBe(0)
    // and the same path does seek with a good position
    p.command({ action: 'seek', position: 5 })
    expect(el.currentTime).toBe(5)
  })

  it('reports on the media events play, pause, ended and seeked, reading the element when the page set no position', () => {
    const el = media({ duration: 180, playbackRate: 1.5 })
    const p = makePage({ elements: [el] })
    p.inject()
    expect(p.reports()).toHaveLength(1)
    el.paused = false
    el.currentTime = 12
    p.mediaEvent('play', el)
    expect(p.reports().at(-1)).toMatchObject({ playing: true, position: 12, duration: 180, rate: 1.5, readAt: p.now() })
    p.advance(300)
    el.currentTime = 90
    p.mediaEvent('seeked', el)
    expect(p.reports().at(-1)).toMatchObject({ position: 90, readAt: p.now() })
    el.paused = true
    p.mediaEvent('pause', el)
    expect(p.reports().at(-1).playing).toBe(false)
    el.ended = true
    p.mediaEvent('ended', el)
    expect(p.reports()).toHaveLength(5)
  })

  it("takes the page's position state, read when it was set", () => {
    const p = makePage({ metadata: track, playbackState: 'paused' })
    p.inject()
    p.advance(5000)
    p.session.setPositionState({ duration: 300, position: 20, playbackRate: 2 })
    expect(p.calls.setPositionState).toBe(1)
    expect(p.session.position).toEqual({ duration: 300, position: 20, playbackRate: 2 })
    expect(p.reports().at(-1)).toMatchObject({ position: 20, duration: 300, rate: 2, readAt: p.now() })
  })

  it('throttles position reports to one a second, the last one sent at the end', () => {
    const p = makePage({ metadata: track, playbackState: 'playing' })
    p.inject()
    p.advance(2000)
    const before = p.reports().length
    for (let i = 0; i < 10; i++) {
      p.session.setPositionState({ duration: 300, position: i, playbackRate: 1 })
      p.advance(50)
    }
    // the first at once (it brings the duration), the rest held
    expect(p.reports().length - before).toBe(1)
    p.advance(1000)
    const sent = p.reports().slice(before)
    expect(sent.map((r) => r.position)).toEqual([0, 9])
    expect(sent[1].readAt - sent[0].readAt).toBe(450)
    // A steady stream every 100 ms: one a second, each the latest.
    p.advance(5000)
    for (let i = 0; i < 40; i++) {
      p.session.setPositionState({ duration: 300, position: 100 + i, playbackRate: 1 })
      p.advance(100)
    }
    p.advance(2000)
    expect(p.reports().slice(before + 2).map((r) => r.position)).toEqual([100, 109, 119, 129, 139])
  })

  it('throttles position reports while paused too', () => {
    const p = makePage({ metadata: track, playbackState: 'paused' })
    p.inject()
    p.session.setPositionState({ duration: 300, position: 1, playbackRate: 1 })
    p.advance(100)
    p.session.setPositionState({ duration: 300, position: 2, playbackRate: 1 })
    p.advance(100)
    p.session.setPositionState({ duration: 300, position: 3, playbackRate: 1 })
    expect(p.reports().map((r) => r.position)).toEqual([undefined, 1])
    p.advance(1000)
    expect(p.reports().map((r) => r.position)).toEqual([undefined, 1, 3])
  })

  it('drops a held position report when another report went out meanwhile', () => {
    const p = makePage({ metadata: track, playbackState: 'playing' })
    p.inject()
    p.session.setPositionState({ duration: 300, position: 1, playbackRate: 1 })
    p.advance(100)
    p.session.setPositionState({ duration: 300, position: 2, playbackRate: 1 })
    p.advance(100)
    // a forced report carries the latest position already
    p.session.playbackState = 'paused'
    p.advance(3000)
    expect(p.reports().map((r) => [r.position, r.playing])).toEqual([
      [undefined, true],
      [1, true],
      [2, false],
    ])
  })

  it('does not throttle a change that is not the position alone', () => {
    const p = makePage({ metadata: track, playbackState: 'playing' })
    p.inject()
    p.session.setPositionState({ duration: 300, position: 1, playbackRate: 1 })
    p.session.metadata = { ...track, title: 'Next song' }
    p.session.playbackState = 'paused'
    expect(p.reports().map((r) => [r.title, r.playing])).toEqual([
      ['Song', true],
      ['Song', true],
      ['Next song', true],
      ['Next song', false],
    ])
  })

  it('reports the largest artwork by its sizes, else the last', () => {
    const p = makePage()
    p.inject()
    p.session.metadata = {
      title: 'A',
      artwork: [
        { src: 'https://img.example.com/512.jpg', sizes: '512x512' },
        { src: 'https://img.example.com/96.jpg', sizes: '96x96 128x128' },
        { src: 'https://img.example.com/256.jpg', sizes: '256x256' },
      ],
    }
    expect(p.reports().at(-1).artwork).toBe('https://img.example.com/512.jpg')
    p.session.metadata = { title: 'B', artwork: [{ src: 'https://img.example.com/1.jpg' }, { src: 'https://img.example.com/2.jpg' }] }
    expect(p.reports().at(-1).artwork).toBe('https://img.example.com/2.jpg')
    p.session.metadata = { title: 'C', artwork: [] }
    expect(p.reports().at(-1).artwork).toBeNull()
  })

  it('clips long texts on code points and drops an artwork too long, keeping the rest of the track', () => {
    const p = makePage({ playbackState: 'playing' })
    p.inject()
    const pair = '\u{1F600}'
    p.session.metadata = {
      title: 'z'.repeat(70_000),
      artist: `${'a'.repeat(1023)}${pair}`,
      album: 'tab\there\u0000\ud800',
      artwork: [{ src: `data:image/png;base64,${'A'.repeat(50_000)}`, sizes: '512x512' }],
    }
    const detail = p.dispatched.at(-1)!.detail as string
    expect(detail.length).toBeLessThan(64_000)
    const r = JSON.parse(detail)
    expect(r.title).toBe('z'.repeat(1024))
    expect(r.artist).toBe('a'.repeat(1023))
    expect(r.album).toBe('tab here �')
    expect(r.artwork).toBeNull()
    expect(normalizeTrack(r, 'music.example.com')).toMatchObject({ title: 'z'.repeat(256), artwork: null, playing: true })
  })

  it('reads only the start of a huge title, with the same result', () => {
    const p = makePage()
    p.inject()
    const pair = '\u{1F600}'
    const head = `${'a'.repeat(1023)}${pair}`
    p.session.metadata = { title: `${head}${'b'.repeat(5_000_000)}`, artist: head }
    const r = p.reports().at(-1)
    expect(r.title).toBe('a'.repeat(1023))
    expect(r.title).toBe(r.artist)
    const pairAtCut = `${'c'.repeat(1022)}${pair}${'d'.repeat(5_000_000)}`
    p.session.metadata = { title: pairAtCut }
    expect(p.reports().at(-1).title).toBe(`${'c'.repeat(1022)}${pair}`)
  })

  it('keeps the largest report it can build under the relay bound', () => {
    const p = makePage({ playbackState: 'playing' })
    p.inject()
    const worst = '"\\'.repeat(5000)
    p.session.metadata = { title: worst, artist: worst, album: worst, artwork: [{ src: `https://img.example.com/${'b'.repeat(47_900)}` }] }
    const detail = p.dispatched.at(-1)!.detail as string
    expect(detail.length).toBeLessThan(64_000)
    expect(JSON.parse(detail).artwork).toMatch(/^https:\/\/img\.example\.com\//)
  })

  it('hears an element the page plays outside the document, and drives it', () => {
    const p = makePage()
    p.inject()
    const audio = new p.HTMLMediaElement()
    void audio.play()
    expect(audio.paused).toBe(false)
    audio.fire('play')
    audio.fire('playing')
    expect(p.reports().at(-1)).toMatchObject({ playing: true, actions: ['play', 'pause', 'seek'], duration: 120 })
    audio.currentTime = 30
    audio.fire('timeupdate')
    // a position alone: held to the end of the second
    expect(p.reports().at(-1).position).toBe(0)
    p.advance(1000)
    expect(p.reports().at(-1).position).toBe(30)
    p.command({ action: 'pause' })
    expect(audio.pauses).toBe(1)
    audio.fire('pause')
    expect(p.reports().at(-1).playing).toBe(false)
    // listened to once, however often it plays
    void audio.play()
    void audio.play()
    const n = p.reports().length
    audio.fire('ended')
    expect(p.reports().length).toBe(n + 1)
  })

  it('never takes an element whose autoplay the browser refused as the one to drive', async () => {
    const p = makePage({ metadata: track })
    p.inject()
    const audio = new p.HTMLMediaElement()
    audio.blocked = true
    await expect(audio.play()).rejects.toThrow('NotAllowedError')
    // no `playing` event: nothing to drive
    expect(p.reports().at(-1).actions).toEqual([])
    const played = vi.spyOn(audio, 'play')
    p.command({ action: 'play' })
    p.command({ action: 'pause' })
    expect(played).not.toHaveBeenCalled()
    expect(audio.pauses).toBe(0)
  })

  it('lets go of an element outside the document once it has ended, or once another plays', () => {
    const p = makePage({ metadata: track })
    p.inject()
    const first = new p.HTMLMediaElement()
    const second = new p.HTMLMediaElement()
    void first.play()
    first.fire('playing')
    expect(p.reports().at(-1).actions).toEqual(['play', 'pause', 'seek'])
    void second.play()
    second.fire('playing')
    first.paused = true
    p.command({ action: 'pause' })
    expect(second.pauses).toBe(1)
    expect(first.pauses).toBe(0)
    second.ended = true
    second.fire('ended')
    expect(p.reports().at(-1).actions).toEqual([])
    p.command({ action: 'play' })
    expect(second.paused).toBe(true)
  })

  it("wraps HTMLMediaElement.prototype.play like the page's own, and lets its errors through", () => {
    const p = makePage()
    p.inject()
    const play = p.HTMLMediaElement.prototype.play
    expect(play).not.toBe(p.nativePlay)
    expect(play.name).toBe('play')
    expect(play.length).toBe(p.nativePlay.length)
    expect(play.toString()).toBe(Function.prototype.toString.call(p.nativePlay))
    expect(play.call({ tagName: 'DIV', play: 1 } as never)).toBeInstanceOf(Promise)
    const broken = Object.create(p.HTMLMediaElement.prototype)
    Object.defineProperty(broken, 'paused', { set() { throw new Error('page error') } })
    expect(() => play.call(broken)).toThrow('page error')
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(p.session), 'metadata')!.set!
    expect(setter.length).toBe(1)
    const sah = Object.getPrototypeOf(p.session).setActionHandler
    expect(sah.length).toBe(2)
    expect(sah.toString()).toContain('setActionHandler(action, fn)')
  })

  it('takes only an audio or video element as the one played last, and prefers one still in the document', () => {
    const a = media()
    const p = makePage({ elements: [a] })
    p.inject()
    p.mediaEvent('playing', { tagName: 'DIV', play: vi.fn() } as never)
    p.command({ action: 'play' })
    expect(a.play).toHaveBeenCalledTimes(1)
    const gone = media({ isConnected: false })
    p.mediaEvent('playing', gone)
    p.command({ action: 'play' })
    expect(a.play).toHaveBeenCalledTimes(2)
    expect(gone.play).not.toHaveBeenCalled()
  })

  it('leaves the page unflagged and unhooked when it cannot take its builtins', () => {
    const p = makePage({ metadata: track })
    expect(() => p.inject({})).not.toThrow()
    expect(Object.getOwnPropertyDescriptor(p.session, Symbol.for('fremkit.fremmusic'))).toBeUndefined()
    expect(p.reports()).toEqual([])
    p.inject()
    expect(p.reports()).toHaveLength(1)
  })

  it('keeps working for the page when reading its metadata throws', () => {
    const p = makePage()
    p.inject()
    const evil = { get title(): string { throw new Error('boom') } }
    expect(() => (p.session.metadata = evil)).not.toThrow()
    expect(p.session.metadata).toBe(evil)
  })

  it('does nothing on a browser without a media session', () => {
    expect(() =>
      new Function('navigator', 'document', 'EventTarget', 'CustomEvent', 'Date', 'setTimeout', source('fremmusic/hook.js'))(
        {}, { addEventListener() {}, querySelectorAll: () => [] }, { prototype: { dispatchEvent() {} } }, FakeCustomEvent, { now: () => 0 }, () => undefined,
      ),
    ).not.toThrow()
  })
})

function runRelay() {
  let clock = 1_000_000
  const timers: Array<{ at: number; fn: () => void }> = []
  const listeners: Record<string, Listener[]> = {}
  const dispatched: Array<{ type: string; detail: unknown }> = []
  const sent: Array<Record<string, unknown>> = []
  const onMessage: Array<(m: unknown, sender: unknown) => unknown> = []
  const window: Record<string, unknown> = {}
  const document = {
    addEventListener: (type: string, fn: Listener) => void (listeners[type] ??= []).push(fn),
    dispatchEvent: (e: FakeCustomEvent) => (dispatched.push({ type: e.type, detail: e.detail }), true),
  }
  const runtime: Record<string, unknown> = {
    id: 'ext',
    sendMessage: (m: Record<string, unknown>) => (sent.push(m), Promise.resolve()),
    onMessage: { addListener: (fn: (m: unknown, sender: unknown) => unknown) => void onMessage.push(fn) },
  }
  const chrome = { runtime }
  const run = () =>
    new Function('window', 'document', 'chrome', 'Date', 'setTimeout', 'CustomEvent', source('fremmusic/relay.js'))(
      window, document, chrome, { now: () => clock }, (fn: () => void, ms: number) => void timers.push({ at: clock + (ms ?? 0), fn }), FakeCustomEvent,
    )
  run()
  const advance = (ms: number) => {
    const until = clock + ms
    for (;;) {
      timers.sort((a, b) => a.at - b.at)
      const next = timers[0]
      if (!next || next.at > until) break
      timers.shift()
      clock = next.at
      next.fn()
    }
    clock = until
  }
  const post = (data: unknown) => {
    for (const fn of listeners[EVENT] ?? []) fn({ detail: JSON.stringify(data) })
  }
  const raw = (detail: unknown) => {
    for (const fn of listeners[EVENT] ?? []) fn({ detail })
  }
  const message = (m: unknown, sender: unknown = { id: 'ext' }, respond: (answer: unknown) => void = () => undefined) => {
    for (const fn of onMessage) (fn as (m: unknown, s: unknown, r: (a: unknown) => void) => unknown)(m, sender, respond)
  }
  const commands = () => dispatched.filter((d) => d.type === CMD).map((d) => JSON.parse(d.detail as string))
  return { run, window, runtime, listeners, onMessage, sent, post, raw, message, commands, advance }
}

const report = { kind: 'media', title: 'Song', artist: 'Band', album: 'Record', artwork: 'https://img.example.com/a.jpg', playing: true, position: 3, duration: 200, rate: 1, readAt: 1_000_000, actions: ['play', 'pause'] }

describe('fremmusic/relay.js', () => {
  it('forwards a report to the worker as music.event', () => {
    const r = runRelay()
    r.post(report)
    expect(r.sent).toEqual([{ target: 'worker', type: 'music.event', ...report }])
  })

  it('forwards at most four a second, the last one kept for the end', () => {
    const r = runRelay()
    for (let i = 0; i < 20; i++) {
      r.post({ ...report, position: i })
      r.advance(10)
    }
    expect(r.sent).toHaveLength(1)
    r.advance(1000)
    expect(r.sent.map((m) => m.position)).toEqual([0, 19])
    for (let i = 0; i < 100; i++) {
      r.post({ ...report, position: 100 + i })
      r.advance(10)
    }
    r.advance(1000)
    // one every 250 ms, each the latest held
    expect(r.sent.slice(2).map((m) => m.position)).toEqual([100, 124, 149, 174, 199])
  })

  it('forwards only the fields it knows, of the right type, and drops anything else', () => {
    const r = runRelay()
    r.post({ kind: 'navigate', title: 'x' })
    r.post(null)
    r.post('media')
    r.raw('{nope')
    r.raw({ kind: 'media', title: 'object detail' })
    // A detail over what the hook can build is forged: dropped whole.
    r.raw(JSON.stringify({ ...report, title: 'z'.repeat(70_000) }))
    expect(r.sent).toEqual([])
    // A long text under it is clipped, never split in a surrogate pair.
    r.post({ kind: 'media', title: 'z'.repeat(5000), artist: `${'a'.repeat(1023)}\u{1F600}` })
    expect(r.sent).toEqual([{ target: 'worker', type: 'music.event', kind: 'media', title: 'z'.repeat(1024), artist: 'a'.repeat(1023) }])
    r.sent.length = 0
    r.advance(1000)
    r.post({ kind: 'media', title: 7, artist: ['x'], playing: 'yes', position: '3', actions: ['play', 'hack', 3], tabId: 9, extra: 1 })
    expect(r.sent).toEqual([{ target: 'worker', type: 'music.event', kind: 'media', actions: ['play'] }])
  })

  it("re-dispatches the worker's command to the hook, known actions only", () => {
    const r = runRelay()
    r.message({ type: 'fremmusic.command', action: 'next' })
    r.message({ type: 'fremmusic.command', action: 'seek', position: 12.5 })
    r.message({ type: 'fremmusic.command', action: 'focus' })
    r.message({ type: 'fremmusic.command', action: 'seek', position: -3 })
    r.message({ type: 'other', action: 'play' })
    r.message({ type: 'fremmusic.command', action: 'play' }, { id: 'another-extension' })
    expect(r.commands()).toEqual([{ action: 'next' }, { action: 'seek', position: 12.5 }])
  })

  it("answers the worker's liveness ping, and only this extension's", () => {
    const r = runRelay()
    const answers: unknown[] = []
    r.message({ type: 'fremmusic.ping' }, { id: 'ext' }, (a) => answers.push(a))
    r.message({ type: 'fremmusic.ping' }, { id: 'another-extension' }, (a) => answers.push(a))
    expect(answers).toEqual([{ ok: true }])
    expect(r.commands()).toEqual([])
    // An orphaned relay does not say it is alive.
    delete r.runtime.id
    r.message({ type: 'fremmusic.ping' }, { id: 'ext' }, (a) => answers.push(a))
    expect(answers).toHaveLength(1)
  })

  it('adds no second listener when injected again', () => {
    const r = runRelay()
    r.run()
    expect(r.listeners[EVENT]).toHaveLength(1)
    expect(r.onMessage).toHaveLength(1)
    r.post(report)
    expect(r.sent).toHaveLength(1)
    r.message({ type: 'fremmusic.command', action: 'play' })
    expect(r.commands()).toHaveLength(1)
  })

  it('takes over from a relay an extension reload orphaned', () => {
    const r = runRelay()
    delete r.runtime.id
    // An orphan forwards nothing...
    r.post(report)
    expect(r.sent).toEqual([])
    // ...and the next injection registers its own listeners rather than standing aside.
    r.run()
    expect(r.listeners[EVENT]).toHaveLength(2)
    expect(r.onMessage).toHaveLength(2)
  })

  it('writes nothing on the page', () => {
    expect(source('fremmusic/relay.js')).not.toMatch(/dataset|setAttribute|postMessage/)
    expect(source('fremmusic/hook.js')).not.toMatch(/dataset|setAttribute|postMessage/)
  })
})

describe('a page with both scripts', () => {
  it('carries a command from the relay to the hook and a report back, once each when both are injected twice', () => {
    const el = media()
    const p = makePage({ metadata: track, playbackState: 'paused', elements: [el] })
    // The relay shares the page's document.
    const sent: Array<Record<string, unknown>> = []
    const onMessage: Array<(m: unknown, s: unknown) => unknown> = []
    const isolated: Record<string, unknown> = {}
    const chrome = {
      runtime: {
        id: 'ext',
        sendMessage: (m: Record<string, unknown>) => (sent.push(m), Promise.resolve()),
        onMessage: { addListener: (fn: (m: unknown, s: unknown) => unknown) => void onMessage.push(fn) },
      },
    }
    const relayDoc = {
      addEventListener: p.document.addEventListener,
      dispatchEvent: (e: FakeCustomEvent) => (p.fire(e.type, { type: e.type, detail: e.detail }), true),
    }
    const injectRelay = () =>
      new Function('window', 'document', 'chrome', 'Date', 'setTimeout', 'CustomEvent', source('fremmusic/relay.js'))(
        isolated, relayDoc, chrome, { now: p.now }, () => undefined, FakeCustomEvent,
      )
    injectRelay()
    p.inject()
    injectRelay()
    p.inject()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ target: 'worker', type: 'music.event', title: 'Song', playing: false })
    for (const fn of onMessage) fn({ type: 'fremmusic.command', action: 'play' }, { id: 'ext' })
    expect(el.play).toHaveBeenCalledTimes(1)
  })
})
