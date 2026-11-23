// Which pages Fremmusic follows: the sites the user listed, nothing by default.
//
// Storage shape: chrome.storage.local.fremmusic = {
//   on?: boolean,                                   // absent = on
//   hosts: Array<{ pattern: string, owned: boolean }>,
// }
// `owned` is true when Fremmusic itself requested the host's origins (they were not already granted),
// so only then may it give them back when the host is removed.

import { parsePattern, releasableOrigins } from './devhosts.js'

/** A music host as `{ pattern, permissions }`, with the same acceptance and refusals as a Fremdev pattern. */
export function parseMusicHost(input) {
  return parsePattern(input)
}

/** The lowercase hostname of an http(s) URL, else null. */
export function hostOfUrl(url) {
  try {
    const u = new URL(url)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname.toLowerCase() : null
  } catch {
    return null
  }
}

function matches(host, pattern) {
  if (!pattern.includes('*')) return host === pattern
  const dot = pattern.indexOf('.')
  const first = pattern.slice(0, dot)
  const rest = pattern.slice(dot)
  const at = host.indexOf('.')
  if (first === '*') return host.endsWith(rest) && host.length > rest.length
  if (at < 0 || host.slice(at) !== rest) return false
  const [head, tail] = first.split('*')
  const label = host.slice(0, at)
  return label.length >= head.length + tail.length && label.startsWith(head) && label.endsWith(tail)
}

/** Whether a page URL is on one of the hosts: exact, or the one `*` in the first label. */
export function matchesHost(url, hosts) {
  const host = hostOfUrl(url)
  return host !== null && (hosts ?? []).some((p) => typeof p === 'string' && matches(host, p))
}

/**
 * The origins to give back when `entry` is removed: none unless Fremmusic owns them, and none that
 * another music entry, a Fremdev pattern or a Fremdev built-in origin still covers.
 * Release is all-or-nothing per entry: both origins of a pattern are covered together.
 */
export function originsToRelease(entry, rest, fremdevPatterns) {
  if (!entry?.owned) return []
  const others = [...(rest ?? []).map((e) => e.pattern), ...(fremdevPatterns ?? [])]
  return releasableOrigins(entry.pattern, others, []) ?? []
}

/**
 * The music hosts after the Fremdev pattern `devPattern` left the dev list (`devRest` the patterns
 * still there, `held` every origin the extension holds). When the music sites alone kept its origins
 * from going back, each unowned entry that covers them becomes owned, so removing it later gives
 * them back instead of leaving a grant nobody owns.
 */
export function adoptOnDevRemoval(devPattern, devRest, held, hosts) {
  const list = hosts ?? []
  const musicOrigins = new Set(list.flatMap((h) => parsePattern(h.pattern)?.permissions ?? []))
  const rest = devRest ?? []
  const all = held ?? []
  if (releasableOrigins(devPattern, [...rest, ...list.map((h) => h.pattern)], all)) return list
  if (!releasableOrigins(devPattern, rest, all.filter((o) => !musicOrigins.has(o)))) return list
  // Null against that one pattern alone: it overlaps the Fremdev pattern's origins.
  return list.map((h) => (!h.owned && releasableOrigins(devPattern, [h.pattern], []) === null ? { ...h, owned: true } : h))
}
