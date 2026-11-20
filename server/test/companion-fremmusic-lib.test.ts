import { describe, expect, it } from 'vitest'
// @ts-expect-error plain JS module outside server/, no declarations
import { chooseShown, MUSIC_ACTIONS, normalizeTrack, startedAtAfter } from '../../companion/lib/music.js'
// @ts-expect-error plain JS module outside server/, no declarations
import { hostOfUrl, matchesHost, originsToRelease, parseMusicHost } from '../../companion/lib/musichosts.js'

describe('musichosts', () => {
  it('parses a host like Fremdev does', () => {
    expect(parseMusicHost('Music.Example.com ')).toEqual({
      pattern: 'music.example.com',
      permissions: ['http://music.example.com/*', 'https://music.example.com/*'],
    })
    for (const bad of ['*.co.uk', 'a*b*.example.com', 'localhost', '192.168.*.1']) expect(parseMusicHost(bad)).toBeNull()
  })

  it('reads the host of an http(s) url', () => {
    expect(hostOfUrl('https://Music.Example.com/x')).toBe('music.example.com')
    expect(hostOfUrl('ftp://music.example.com/')).toBeNull()
    expect(hostOfUrl('nope')).toBeNull()
  })

  it('matches exact hosts and one-star first labels', () => {
    expect(matchesHost('https://music.example.com/watch?v=1', ['music.example.com'])).toBe(true)
    expect(matchesHost('https://x.music.example.com/', ['music.example.com'])).toBe(false)
    expect(matchesHost('https://eu.radio.example.org/', ['*.radio.example.org'])).toBe(true)
    expect(matchesHost('https://a.b.radio.example.org/', ['*.radio.example.org'])).toBe(true)
    expect(matchesHost('https://radio.example.org/', ['*.radio.example.org'])).toBe(false)
    expect(matchesHost('https://axb.example.com/', ['a*b.example.com'])).toBe(true)
    expect(matchesHost('https://ab.example.com/', ['a*b.example.com'])).toBe(true)
    expect(matchesHost('https://acd.example.com/', ['a*b.example.com'])).toBe(false)
    expect(matchesHost('https://axb.sub.example.com/', ['a*b.example.com'])).toBe(false)
    expect(matchesHost('chrome://settings', ['music.example.com'])).toBe(false)
  })

  it('releases only what Fremmusic owns and nothing else still covers', () => {
    const both = ['http://music.example.com/*', 'https://music.example.com/*']
    expect(originsToRelease({ pattern: 'music.example.com', owned: false }, [], [])).toEqual([])
    expect(originsToRelease({ pattern: 'music.example.com', owned: true }, [], [])).toEqual(both)
    expect(originsToRelease({ pattern: 'music.example.com', owned: true }, [], ['music.example.com'])).toEqual([])
    expect(originsToRelease({ pattern: 'music.example.com', owned: true }, [{ pattern: '*.example.com', owned: true }], [])).toEqual([])
    expect(originsToRelease({ pattern: 'music.example.com', owned: true }, [{ pattern: 'radio.example.org', owned: true }], [])).toEqual(both)
    // parseMusicHost refuses every host a Fremdev built-in covers, so none can be listed; a built-in
    // spelled directly is the closest case and must still release nothing.
    expect(originsToRelease({ pattern: 'localhost', owned: true }, [], [])).toEqual([])
    expect(originsToRelease({ pattern: 'app.test', owned: true }, [], [])).toEqual([])
  })
})

describe('music lib', () => {
  const H = 'music.example.com'
  const track = (over = {}) => normalizeTrack({ title: 'T', playing: true, ...over }, H)

  it('clips on code points without splitting a pair', () => {
    const t = track({ title: '\u{1F3B5}'.repeat(300) })
    expect([...t.title]).toHaveLength(256)
    expect(t.title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  })

  it('keeps only safe artwork', () => {
    expect(track({ artwork: 'javascript:alert(1)' }).artwork).toBeNull()
    expect(track({ artwork: 'http://img.example.com/a.jpg' }).artwork).toBeNull()
    expect(track({ artwork: 'data:image/png;base64,' + 'A'.repeat(50000) }).artwork).toBeNull()
    expect(track({ artwork: 'https://img.example.com/a.jpg' }).artwork).toBe('https://img.example.com/a.jpg')
    expect(track({ artwork: 'data:image/webp;base64,AAAA' }).artwork).toBe('data:image/webp;base64,AAAA')
  })

  it('bounds numbers and actions', () => {
    expect(track({ position: NaN }).position).toBeNull()
    expect(track({ position: -1 }).position).toBeNull()
    expect(track({ position: Infinity }).position).toBeNull()
    expect(track({ duration: Infinity }).duration).toBeNull()
    expect(track({ position: 500, duration: 200 })).toMatchObject({ position: 200, duration: 200 })
    expect(track({ rate: 0 }).rate).toBe(1)
    expect(track({ rate: 17 }).rate).toBe(1)
    expect(track({ rate: 1.5 }).rate).toBe(1.5)
    expect(track({ actions: ['next', 'next', 'dance'] }).actions).toEqual(['next'])
    expect(MUSIC_ACTIONS).toEqual(['play', 'pause', 'previous', 'next', 'seek'])
  })

  it('refuses a track with no title that is not playing', () => {
    expect(normalizeTrack({ title: ' ', playing: false }, H)).toBeNull()
    expect(normalizeTrack(null, H)).toBeNull()
    expect(normalizeTrack({ playing: true }, H)).not.toBeNull()
  })

  it('chooses the most recently started tab', () => {
    const t = track()
    const tab = (tabId: number, startedAt: number, extra = {}) => ({ tabId, incognito: false, startedAt, track: t, ...extra })
    expect(chooseShown([], null)).toBeNull()
    expect(chooseShown([tab(1, 10), tab(2, 20)], null)).toMatchObject({ tabId: 2 })
    expect(chooseShown([tab(1, 10), tab(2, 20, { incognito: true })], null)).toMatchObject({ tabId: 1 })
    expect(chooseShown([tab(1, 10), tab(2, 20)], 2)).toMatchObject({ tabId: 1 })
    expect(chooseShown([tab(1, 10, { track: null })], null)).toBeNull()
    expect(chooseShown([tab(5, 10), tab(3, 10)], null)).toMatchObject({ tabId: 3 })
  })

  it('stamps startedAt when playback begins', () => {
    const playing = track()
    const paused = track({ playing: false })
    expect(startedAtAfter(null, playing, 99)).toBe(99)
    expect(startedAtAfter({ playing: false, startedAt: 5 }, playing, 99)).toBe(99)
    expect(startedAtAfter({ playing: true, startedAt: 5 }, playing, 99)).toBe(5)
    expect(startedAtAfter(null, paused, 99)).toBe(99)
    expect(startedAtAfter({ playing: true, startedAt: 5 }, paused, 99)).toBe(5)
  })
})
