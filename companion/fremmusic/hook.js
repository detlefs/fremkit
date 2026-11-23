// Fremmusic's hook, run in a music tab's own world (MAIN): at document_start on a listed site, or
// on the click of a manual send once the page has loaded. It reports what the page tells its
// media session (metadata, playback state, position, the actions it handles) to the relay
// (fremmusic/relay.js), and runs the Edge's commands through the page's own handlers, or, without
// one, on the page's media element.
//
// It changes nothing the page relies on: every wrapper calls the original first, with the page's
// arguments, and lets its errors through; what the hook adds runs inside try/catch.
//
// A classic script, registered with chrome.scripting: no import. The report is raw: the worker
// bounds and checks it with normalizeTrack (lib/music.js), whose fields it carries.
//
// Transport: a CustomEvent of one fixed type on `document`, its detail a JSON string, as Fremdev's
// hook does (see fremdev/hook.js for why not a window `message` nor a DOM attribute). The page can
// dispatch the same events itself; a forged report only changes what the Edge shows for this tab
// (the worker takes the tab from Chrome), and a forged command only asks the page to do what its
// own controls do.

;(() => {
// Everything the hook calls later, taken now, before the page can replace it, and before the flag
// below: a throw here leaves the page unflagged and unhooked, and never reaches its onerror.
let take
try {
  const doc = document
  // The top frame's first report always goes out, empty or not: a listed tab that reloads, or loads
  // another page of its host, then replaces the old page's track (an empty report is no track).
  const isTop = window.top === window
  const session = navigator.mediaSession
  if (!session || typeof session !== 'object') return
  const Media = typeof HTMLMediaElement === 'function' ? HTMLMediaElement : null
  take = {
    session,
    proto: Object.getPrototypeOf(session),
    doc,
    dispatch: EventTarget.prototype.dispatchEvent,
    addListener: EventTarget.prototype.addEventListener,
    Custom: CustomEvent,
    query: doc.querySelectorAll.bind(doc),
    now: Date.now,
    later: setTimeout,
    reflectApply: Reflect.apply,
    fnToString: Function.prototype.toString,
    gopd: Object.getOwnPropertyDescriptor,
    defineProperty: Object.defineProperty,
    getProto: Object.getPrototypeOf,
    quote: JSON.stringify,
    parse: JSON.parse,
    hasOwn: Object.prototype.hasOwnProperty,
    isFiniteNumber: Number.isFinite,
    mediaProto: Media ? Media.prototype : null,
    WeakSetOf: WeakSet,
    MapOf: Map,
    isTop,
  }
} catch {
  return
}
const {
  session, proto, doc, dispatch, addListener, Custom, query, now, later, reflectApply, fnToString, gopd, defineProperty, getProto,
  quote, parse, hasOwn, isFiniteNumber, mediaProto, WeakSetOf, MapOf, isTop,
} = take

// Once per page, whichever extension run injects it: a manual send and then the host listed, or an
// extension update, inject it again over a hook that still runs, and a second set of wrappers would
// report every change twice.
const FLAG = Symbol.for('fremkit.fremmusic')
try {
  if (gopd(session, FLAG)) return
  defineProperty(session, FLAG, { value: true, configurable: true, enumerable: false, writable: false })
} catch {
  return
}

// Everything after the flag runs in this one try: whatever the page broke, nothing reaches it.
try {

const EVENT = '__fremkit_fremmusic__'
const CMD = '__fremkit_fremmusic_cmd__'
/** A report that changes only the position goes out at most this often. */
const POSITION_MS = 1000
/**
 * Bounds, so that a report's JSON stays under the relay's 64 000 characters by construction:
 * three texts of at most 1 024 units, none escaped to more than twice its length (no control
 * character, no lone surrogate), and an artwork of at most 48 000 characters, escaped or not
 * (lib/music.js MAX_DATA_ARTWORK).
 */
const MAX_TEXT = 1024
const MAX_ARTWORK = 48000

/** The Edge's actions and the MediaSession's. */
const TO_SESSION = { play: 'play', pause: 'pause', previous: 'previoustrack', next: 'nexttrack', seek: 'seekto' }
const FROM_SESSION = { play: 'play', pause: 'pause', previoustrack: 'previous', nexttrack: 'next', seekto: 'seek' }
const ORDER = ['play', 'pause', 'previous', 'next', 'seek']
/**
 * The media events heard: `playing` too, to learn which element really plays (a rejected play()
 * never fires it). Every list here is walked by index: a page may have broken Array's iterator.
 */
const PLAYING = 'playing'
const HEARD = ['play', 'pause', 'ended', 'seeked', PLAYING]
const TEXTS = ['title', 'artist', 'album']

/** The page's handlers, by MediaSession action. */
const handlers = new MapOf()
/** The page's last setPositionState, and when it set it. */
let positionState = null
/** The media element that played last. */
let lastPlayed = null
/** Elements outside the document the hook listens to, once each. */
const followed = new WeakSetOf()

const accessor = (key) => {
  for (let at = proto; at !== null; at = getProto(at)) {
    const d = gopd(at, key)
    if (d) return { owner: at, key, d }
  }
  return null
}
const metadataProp = accessor('metadata')
const stateProp = accessor('playbackState')
const read = (prop) => {
  try {
    return prop && typeof prop.d.get === 'function' ? reflectApply(prop.d.get, session, []) : undefined
  } catch {
    return undefined
  }
}

const CONTROL = /[\u0000-\u001f\u007f]/g
const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g
/**
 * A text with no control character nor lone surrogate, cut to MAX_TEXT units without splitting a
 * pair. Only its first MAX_TEXT + 1 units are looked at (the one after the cut tells whether the
 * last is half of a pair), so a page's multi-megabyte title costs no more than a short one.
 */
const clipText = (s) => {
  let t = s.slice(0, MAX_TEXT + 1).replace(CONTROL, ' ').replace(LONE, '\ufffd')
  if (t.length > MAX_TEXT) {
    t = t.slice(0, MAX_TEXT)
    const last = t.charCodeAt(t.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) t = t.slice(0, -1)
  }
  return t
}

const textOf = (o, key) => {
  try {
    const v = o[key]
    return typeof v === 'string' ? clipText(v) : undefined
  } catch {
    return undefined
  }
}

/** The largest declared area of an artwork's `sizes` ("96x96 128x128"); 0 when it declares none. */
const sideOf = (sizes) => {
  if (typeof sizes !== 'string') return 0
  let best = 0
  const parts = sizes.split(/\s+/)
  for (let i = 0; i < parts.length; i++) {
    const m = /^(\d+)x(\d+)$/i.exec(parts[i])
    if (m) best = Math.max(best, Number(m[1]) * Number(m[2]))
  }
  return best
}

/** The artwork's largest entry by `sizes`, else its last; its src, or null (null too when too long). */
const artworkOf = (metadata) => {
  try {
    const list = metadata.artwork
    if (!list || typeof list.length !== 'number' || list.length === 0) return null
    let pick = null
    let best = 0
    for (let i = 0; i < list.length; i++) {
      const side = sideOf(list[i] && list[i].sizes)
      if (side > best) {
        best = side
        pick = list[i]
      }
    }
    if (!pick) pick = list[list.length - 1]
    const src = pick && pick.src
    if (typeof src !== 'string' || src === '' || src.length > MAX_ARTWORK) return null
    return quote(src).length <= MAX_ARTWORK + 2 ? src : null
  } catch {
    return null
  }
}

const isMedia = (el) => {
  try {
    const tag = el && el.tagName
    return tag === 'AUDIO' || tag === 'VIDEO'
  } catch {
    return false
  }
}
const isConnected = (el) => {
  try {
    return el.isConnected === true
  } catch {
    return false
  }
}
/** The page's audio and video elements in the document. */
const elements = () => {
  try {
    return query('audio, video')
  } catch {
    return []
  }
}
const isPlaying = (el) => {
  try {
    return el.paused === false && el.ended !== true
  } catch {
    return false
  }
}
/**
 * The element the Edge drives: one playing in the document, else the one played last while it plays
 * or is still in the document, else the first in the document, else the one played last (an
 * `new Audio()` the page never added); null without any.
 */
const currentElement = () => {
  const list = elements()
  for (let i = 0; i < list.length; i++) if (isPlaying(list[i])) return list[i]
  if (lastPlayed && (isPlaying(lastPlayed) || isConnected(lastPlayed))) return lastPlayed
  if (list.length > 0) return list[0]
  return lastPlayed
}

const finite = (n) => (typeof n === 'number' && isFiniteNumber(n) ? n : undefined)

const build = () => {
  const report = { kind: 'media' }
  const metadata = read(metadataProp)
  if (metadata && typeof metadata === 'object') {
    for (let i = 0; i < TEXTS.length; i++) {
      const v = textOf(metadata, TEXTS[i])
      if (v !== undefined) report[TEXTS[i]] = v
    }
    report.artwork = artworkOf(metadata)
  }
  const el = currentElement()
  const state = read(stateProp)
  report.playing = state === 'playing' ? true : state === 'paused' ? false : el !== null && isPlaying(el)
  if (positionState) {
    const { position, duration, rate, at } = positionState
    if (position !== undefined) report.position = position
    if (duration !== undefined) report.duration = duration
    if (rate !== undefined) report.rate = rate
    report.readAt = at
  } else {
    if (el) {
      try {
        const position = finite(el.currentTime)
        const duration = finite(el.duration)
        const rate = finite(el.playbackRate)
        if (position !== undefined) report.position = position
        if (duration !== undefined) report.duration = duration
        if (rate !== undefined) report.rate = rate
      } catch {
        // an element that cannot be read: no position
      }
    }
    report.readAt = now()
  }
  const actions = []
  for (let i = 0; i < ORDER.length; i++) {
    const action = ORDER[i]
    if (handlers.has(TO_SESSION[action]) || (el !== null && (action === 'play' || action === 'pause' || action === 'seek'))) actions[actions.length] = action
  }
  report.actions = actions
  return report
}

/** Whether there is anything to tell: metadata, a state, a handler or an element. */
const hasMedia = () => {
  const metadata = read(metadataProp)
  const state = read(stateProp)
  return (metadata !== null && metadata !== undefined) || (state !== undefined && state !== 'none') || handlers.size > 0 || currentElement() !== null
}

/** What the last report said, but for the position and when it was read. */
let lastKey = null
let lastSentAt = -Infinity
/** Counts the reports sent: a held position report whose number has passed is not sent. */
let generation = 0
let held = false

const keyOf = (report) => {
  const { position, readAt, ...rest } = report
  return quote(rest)
}

/** Sends `report`, built by the caller in this same turn, or a fresh one. */
const send = (built) => {
  try {
    const report = built ?? build()
    generation += 1
    held = false
    lastKey = keyOf(report)
    lastSentAt = now()
    reflectApply(dispatch, doc, [new Custom(EVENT, { __proto__: null, detail: quote(report) })])
  } catch {
    // nothing the page should notice
  }
}

/** Something the page did changed what the Edge shows: told at once. */
const changed = () => {
  send()
}

/**
 * The position moved. Told at once when something else changed too; otherwise at most once a
 * second, the latest at the end of the second, unless another report went out meanwhile.
 */
const moved = () => {
  try {
    const t = now()
    const report = build()
    if (keyOf(report) !== lastKey || t - lastSentAt >= POSITION_MS) {
      send(report)
      return
    }
    if (held) return
    held = true
    const mine = generation
    later(() => {
      if (generation !== mine) return
      send()
    }, POSITION_MS - (t - lastSentAt))
  } catch {
    // nothing the page should notice
  }
}

/** Keeps a wrapper looking like the method it wraps: name, length and source text. */
const disguise = (wrapper, original) => {
  try {
    defineProperty(wrapper, 'name', { value: original.name, configurable: true })
    defineProperty(wrapper, 'length', { value: original.length, configurable: true })
    defineProperty(wrapper, 'toString', {
      value: {
        toString() {
          return reflectApply(fnToString, original, [])
        },
      }.toString,
      configurable: true,
      writable: true,
      enumerable: false,
    })
  } catch {
    // a plain wrapper still works
  }
  return wrapper
}

const wrapMethod = (owner, name, after) => {
  const original = owner[name]
  if (typeof original !== 'function') return
  const wrapper = {
    [name](...args) {
      const result = reflectApply(original, this, args)
      try {
        after(this, args)
      } catch {
        // the page's call already ran
      }
      return result
    },
  }[name]
  owner[name] = disguise(wrapper, original)
}

const wrapSetter = (prop, after) => {
  if (!prop || typeof prop.d.set !== 'function' || !prop.d.configurable) return
  const original = prop.d.set
  const wrapper = {
    set [prop.key](value) {
      reflectApply(original, this, [value])
      if (this === session) {
        try {
          after()
        } catch {
          // the page's assignment already ran
        }
      }
    },
  }
  const set = disguise(gopd(wrapper, prop.key).set, original)
  defineProperty(prop.owner, prop.key, { ...prop.d, set })
}

/**
 * A media event: which element played last, and a report. An element becomes the one played last
 * when it really plays (`playing`), not when play() is asked (an autoplay the browser refused never
 * plays); one outside the document is let go once it has ended, since nothing can show it again.
 */
const onMediaEvent = (e) => {
  try {
    const target = e.target
    const type = e.type
    if (type === PLAYING) {
      if (!isMedia(target) || target === lastPlayed) return
      lastPlayed = target
    } else if (type === 'ended' && target === lastPlayed && !isConnected(target)) {
      lastPlayed = null
    }
  } catch {
    // keep reporting
  }
  changed()
}

/**
 * An element the page plays outside the document (`new Audio()`): its events never reach the
 * document, so the hook listens to it, once. One in the document is heard there already.
 */
const follow = (el) => {
  if (!isMedia(el) || isConnected(el) || followed.has(el)) return
  followed.add(el)
  const own = (fn) => (e) => {
    if (!isConnected(el)) fn(e)
  }
  for (let i = 0; i < HEARD.length; i++) reflectApply(addListener, el, [HEARD[i], own(onMediaEvent)])
  reflectApply(addListener, el, ['timeupdate', own(() => moved())])
}

try {
  wrapMethod(proto, 'setActionHandler', (self, args) => {
    if (self !== session) return
    const action = args[0]
    if (typeof action !== 'string') return
    if (typeof args[1] === 'function') handlers.set(action, args[1])
    else handlers.delete(action)
    if (hasOwn.call(FROM_SESSION, action)) changed()
  })
  wrapMethod(proto, 'setPositionState', (self, args) => {
    if (self !== session) return
    const s = args[0]
    if (s === undefined || s === null) {
      positionState = null
    } else {
      positionState = {
        position: finite(s.position),
        duration: finite(s.duration),
        rate: finite(s.playbackRate),
        at: now(),
      }
    }
    moved()
  })
  wrapSetter(metadataProp, changed)
  wrapSetter(stateProp, changed)
} catch {
  // a session the page froze: no hook rather than a broken page
}
try {
  if (mediaProto) wrapMethod(mediaProto, 'play', (self) => follow(self))
} catch {
  // a media element the page froze: elements in the document are still heard
}

for (let i = 0; i < HEARD.length; i++) {
  try {
    reflectApply(addListener, doc, [HEARD[i], onMediaEvent, true])
  } catch {
    // no such event here
  }
}

/** Runs one of the Edge's commands: the page's handler, else its media element. */
const run = (action, position) => {
  const name = TO_SESSION[action]
  const handler = handlers.get(name)
  if (typeof handler === 'function') {
    reflectApply(handler, session, [action === 'seek' ? { action: name, seekTime: position } : { action: name }])
    return
  }
  if (action !== 'play' && action !== 'pause' && action !== 'seek') return
  const el = currentElement()
  if (!el) return
  if (action === 'play') {
    const p = el.play()
    if (p && typeof p.catch === 'function') p.catch(() => undefined)
  } else if (action === 'pause') el.pause()
  else el.currentTime = position
}

try {
  reflectApply(addListener, doc, [
    CMD,
    (e) => {
      try {
        const raw = e.detail
        if (typeof raw !== 'string' || raw.length > 256) return
        const data = parse(raw)
        if (data === null || typeof data !== 'object') return
        const action = data.action
        if (typeof action !== 'string' || !hasOwn.call(TO_SESSION, action)) return
        let position
        if (action === 'seek') {
          position = data.position
          if (typeof position !== 'number' || !isFiniteNumber(position) || position < 0) return
        }
        run(action, position)
      } catch {
        // a handler of the page's that threw: its own business
      }
    },
  ])
} catch {
  // no commands, reports still go out
}

// A page already playing when the hook arrives (a manual send) has set its metadata already. The
// top frame reports even with nothing to tell, so a new page clears the previous one's track; a
// frame without media stays quiet, so it never hides another frame's.
try {
  if (isTop || hasMedia()) send()
} catch {
  // nothing to tell
}

} catch {
  // a page that broke what the hook relies on: no hook, and nothing it should notice
}
})()
