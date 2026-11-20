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
const session = navigator.mediaSession
if (!session || typeof session !== 'object') return

// Once per page, whichever extension run injects it: a manual send and then the host listed, or an
// extension update, inject it again over a hook that still runs, and a second set of wrappers would
// report every change twice.
const FLAG = Symbol.for('fremkit.fremmusic')
try {
  if (Object.getOwnPropertyDescriptor(session, FLAG)) return
  Object.defineProperty(session, FLAG, { value: true, configurable: true, enumerable: false, writable: false })
} catch {
  return
}

const EVENT = '__fremkit_fremmusic__'
const CMD = '__fremkit_fremmusic_cmd__'
/** A report that changes only the position goes out at most this often while playing. */
const POSITION_MS = 1000

/** The Edge's actions and the MediaSession's. */
const TO_SESSION = { play: 'play', pause: 'pause', previous: 'previoustrack', next: 'nexttrack', seek: 'seekto' }
const FROM_SESSION = { play: 'play', pause: 'pause', previoustrack: 'previous', nexttrack: 'next', seekto: 'seek' }
const ORDER = ['play', 'pause', 'previous', 'next', 'seek']

// Taken now, before the page can replace them.
const doc = document
const dispatch = EventTarget.prototype.dispatchEvent
const Custom = CustomEvent
const listen = doc.addEventListener.bind(doc)
const query = doc.querySelectorAll.bind(doc)
const now = Date.now
const later = setTimeout
const reflectApply = Reflect.apply
const fnToString = Function.prototype.toString
const gopd = Object.getOwnPropertyDescriptor
const quote = JSON.stringify
const parse = JSON.parse
const hasOwn = Object.prototype.hasOwnProperty
const isFiniteNumber = Number.isFinite
const proto = Object.getPrototypeOf(session)

/** The page's handlers, by MediaSession action. */
const handlers = new Map()
/** The page's last setPositionState, and when it set it. */
let positionState = null
/** The media element that played last. */
let lastPlayed = null

const accessor = (key) => {
  for (let at = proto; at !== null; at = Object.getPrototypeOf(at)) {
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

const textOf = (o, key) => {
  try {
    const v = o[key]
    return typeof v === 'string' ? v : undefined
  } catch {
    return undefined
  }
}

/** The largest declared side of an artwork's `sizes` ("96x96 128x128"); 0 when it declares none. */
const sideOf = (sizes) => {
  if (typeof sizes !== 'string') return 0
  let best = 0
  for (const part of sizes.split(/\s+/)) {
    const m = /^(\d+)x(\d+)$/i.exec(part)
    if (m) best = Math.max(best, Number(m[1]) * Number(m[2]))
  }
  return best
}

/** The artwork's largest entry by `sizes`, else its last; its src, or null. */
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
    return typeof src === 'string' && src !== '' ? src : null
  } catch {
    return null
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
/** The element playing now, else the one played last, else the first one; null without any. */
const currentElement = () => {
  const list = elements()
  for (let i = 0; i < list.length; i++) if (isPlaying(list[i])) return list[i]
  if (lastPlayed) return lastPlayed
  return list.length > 0 ? list[0] : null
}

const finite = (n) => (typeof n === 'number' && isFiniteNumber(n) ? n : undefined)

const build = () => {
  const report = { kind: 'media' }
  const metadata = read(metadataProp)
  if (metadata && typeof metadata === 'object') {
    for (const key of ['title', 'artist', 'album']) {
      const v = textOf(metadata, key)
      if (v !== undefined) report[key] = v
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
  } else if (el) {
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
    report.readAt = now()
  } else {
    report.readAt = now()
  }
  const actions = []
  for (const action of ORDER) {
    if (handlers.has(TO_SESSION[action]) || (el !== null && (action === 'play' || action === 'pause' || action === 'seek'))) actions.push(action)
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
let held = false

const send = () => {
  try {
    const report = build()
    const { position, readAt, ...rest } = report
    lastKey = quote(rest)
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
 * The page said where it is. Told at once when that changes more than the position, or while
 * paused; otherwise at most once a second, the latest at the end of the second.
 */
const moved = () => {
  try {
    const report = build()
    const { position, readAt, ...rest } = report
    const t = now()
    if (!report.playing || quote(rest) !== lastKey || t - lastSentAt >= POSITION_MS) {
      send()
      return
    }
    if (held) return
    held = true
    later(() => {
      held = false
      send()
    }, POSITION_MS - (t - lastSentAt))
  } catch {
    // nothing the page should notice
  }
}

/** Keeps a wrapper looking like the method it wraps. */
const disguise = (wrapper, original) => {
  try {
    Object.defineProperty(wrapper, 'name', { value: original.name, configurable: true })
    Object.defineProperty(wrapper, 'toString', {
      value: function toString() {
        return reflectApply(fnToString, original, [])
      },
      configurable: true,
      writable: true,
      enumerable: false,
    })
  } catch {
    // a plain wrapper still works
  }
  return wrapper
}

const wrapMethod = (name, after) => {
  const original = proto[name]
  if (typeof original !== 'function') return
  const wrapper = {
    [name](...args) {
      const result = reflectApply(original, this, args)
      if (this === session) {
        try {
          after(args)
        } catch {
          // the page's call already ran
        }
      }
      return result
    },
  }[name]
  proto[name] = disguise(wrapper, original)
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
  Object.defineProperty(prop.owner, prop.key, { ...prop.d, set })
}

try {
  wrapMethod('setActionHandler', (args) => {
    const action = args[0]
    if (typeof action !== 'string') return
    if (typeof args[1] === 'function') handlers.set(action, args[1])
    else handlers.delete(action)
    if (hasOwn.call(FROM_SESSION, action)) changed()
  })
  wrapMethod('setPositionState', (args) => {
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

for (const type of ['play', 'pause', 'ended', 'seeked']) {
  try {
    listen(
      type,
      (e) => {
        try {
          const target = e.target
          if (type === 'play' && target) lastPlayed = target
        } catch {
          // keep reporting
        }
        changed()
      },
      true,
    )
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

listen(CMD, (e) => {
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
})

// A page already playing when the hook arrives (a manual send) has set its metadata already.
if (hasMedia()) send()
})()
