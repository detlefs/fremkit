// Fremmusic: what a music tab reports, bounded, and which tab the Edge shows.

export const MUSIC_ACTIONS = ['play', 'pause', 'previous', 'next', 'seek']

const MAX_TEXT = 256
const MAX_HOST = 253
const MAX_HTTPS_ARTWORK = 2048
// The socket caps a message at 65 536 bytes, so a page's own data: image stays well under it.
const MAX_DATA_ARTWORK = 48000
// The server's own check (DATA_ARTWORK_RE in server/src/companion/protocol.ts): a raster type and a
// clean base64 body. Anything it would refuse is nulled here, so a bad image never costs the track.
const DATA_IMAGE = /^data:image\/(?:jpeg|png|webp|gif|avif);base64,[A-Za-z0-9+/]*={0,2}$/

/** An https: URL that parses, as the server's schema requires. */
function isHttpsUrl(value) {
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

/** A trimmed string clipped to `max` code points (never half of a surrogate pair); '' for a non-string. */
function clip(value, max) {
  if (typeof value !== 'string') return ''
  const chars = Array.from(value.trim())
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('')
}

function artworkOf(value) {
  if (typeof value !== 'string') return null
  if (value.startsWith('https://')) return value.length <= MAX_HTTPS_ARTWORK && isHttpsUrl(value) ? value : null
  if (value.startsWith('data:')) return value.length <= MAX_DATA_ARTWORK && DATA_IMAGE.test(value) ? value : null
  return null
}

const seconds = (n) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null)

/** A page's raw media state as a Track, or null when there is no title and nothing is playing. */
export function normalizeTrack(raw, host) {
  if (!raw || typeof raw !== 'object') return null
  const title = clip(raw.title, MAX_TEXT)
  const playing = raw.playing === true
  if (!title && !playing) return null
  const duration = seconds(raw.duration)
  let position = seconds(raw.position)
  if (position !== null && duration !== null && position > duration) position = duration
  const rate = typeof raw.rate === 'number' && Number.isFinite(raw.rate) && raw.rate > 0 && raw.rate <= 16 ? raw.rate : 1
  const actions = Array.isArray(raw.actions) ? MUSIC_ACTIONS.filter((a) => raw.actions.includes(a)) : []
  return {
    host: clip(host, MAX_HOST),
    title,
    artist: clip(raw.artist, MAX_TEXT),
    album: clip(raw.album, MAX_TEXT),
    artwork: artworkOf(raw.artwork),
    playing,
    position,
    duration,
    rate,
    readAt: seconds(raw.readAt) ?? 0,
    actions,
  }
}

/** The tab the Edge shows: the most recently started, never incognito nor the one Fremplay shares; ties go to the lower tab id. */
export function chooseShown(tabs, fremplayTabId) {
  let best = null
  for (const t of tabs ?? []) {
    if (!t || t.incognito || !t.track || t.tabId === fremplayTabId) continue
    if (!best || t.startedAt > best.startedAt || (t.startedAt === best.startedAt && t.tabId < best.tabId)) best = t
  }
  return best ? { tabId: best.tabId, startedAt: best.startedAt, track: best.track } : null
}

/**
 * When a tab's current stretch of playback began: `now` when it goes from not playing (or unknown)
 * to playing, or when a tab never seen before is first seen paused (so a manual send can show it);
 * otherwise what it was.
 */
export function startedAtAfter(prev, next, now) {
  if (!prev) return now
  if (next.playing && !prev.playing) return now
  return prev.startedAt
}
