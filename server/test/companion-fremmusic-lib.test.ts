import { describe, expect, it } from 'vitest'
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
    expect(matchesHost('chrome://settings', ['music.example.com'])).toBe(false)
  })

  it('releases only what Fremmusic owns and nothing else still covers', () => {
    const both = ['http://music.example.com/*', 'https://music.example.com/*']
    expect(originsToRelease({ pattern: 'music.example.com', owned: false }, [], [])).toEqual([])
    expect(originsToRelease({ pattern: 'music.example.com', owned: true }, [], [])).toEqual(both)
    expect(originsToRelease({ pattern: 'music.example.com', owned: true }, [], ['music.example.com'])).toEqual([])
    expect(originsToRelease({ pattern: 'music.example.com', owned: true }, [{ pattern: '*.example.com', owned: true }], [])).toEqual([])
    expect(originsToRelease({ pattern: 'music.example.com', owned: true }, [{ pattern: 'radio.example.org', owned: true }], [])).toEqual(both)
    expect(originsToRelease({ pattern: 'localhost', owned: true }, [], [])).toEqual([])
  })
})
