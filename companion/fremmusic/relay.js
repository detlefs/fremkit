// Fremmusic's relay, run in the extension's isolated world of a music tab. It takes what the hook
// (fremmusic/hook.js, in the page's world) dispatches and hands it to the worker as `music.event`,
// at most four a second (a report held back is replaced by the next, and the last one is sent at
// the end); it hands the worker's `fremmusic.command` to the hook, and answers its
// `fremmusic.ping` (whether this document still runs the relay).
//
// A classic script, registered with chrome.scripting: no import. It forwards the fields
// normalizeTrack (lib/music.js) reads, each of the type it reads, and nothing else; the worker
// bounds them, and takes the tab from Chrome's sender, never from the message.
//
// Transport: CustomEvents of fixed types on `document`, their detail a JSON string (see
// fremdev/hook.js for why not a window `message` nor a DOM attribute).

;(() => {
  // Once per page; a relay left behind by an extension reload no longer reaches the worker, and
  // the one injected after it takes over. A second injection into a live one adds no listener.
  const alive = () => {
    try {
      return Boolean(chrome.runtime?.id)
    } catch {
      return false
    }
  }
  if (window.__fremmusicRelay?.() === true) return
  window.__fremmusicRelay = alive

  const EVENT = '__fremkit_fremmusic__'
  const CMD = '__fremkit_fremmusic_cmd__'
  /** Four a second. */
  const SPACING_MS = 250
  /**
   * Above what the hook can send (fremmusic/hook.js bounds its report under it by construction): a
   * longer detail is forged, and dropped whole.
   */
  const MAX_DETAIL = 64000
  const MAX_TEXT = 1024
  const MAX_ARTWORK = 48000
  const ACTIONS = ['play', 'pause', 'previous', 'next', 'seek']

  const forward = (report) => {
    if (!alive()) return
    try {
      chrome.runtime.sendMessage({ target: 'worker', type: 'music.event', ...report }).catch(() => undefined)
    } catch {
      // the extension was reloaded or removed: this page's relay is orphaned
    }
  }

  let lastSent = -Infinity
  let pending = null
  let timer = false

  const flush = () => {
    timer = false
    if (!pending) return
    const report = pending
    pending = null
    lastSent = Date.now()
    forward(report)
  }

  const offer = (report) => {
    const t = Date.now()
    if (!timer && t - lastSent >= SPACING_MS) {
      lastSent = t
      forward(report)
      return
    }
    pending = report
    if (!timer) {
      timer = true
      setTimeout(flush, SPACING_MS - (t - lastSent))
    }
  }

  const number = (n) => typeof n === 'number' && Number.isFinite(n)

  /** `s` cut to MAX_TEXT UTF-16 units, never ending on half of a surrogate pair. */
  const clip = (s) => {
    const cut = s.slice(0, MAX_TEXT)
    const last = cut.charCodeAt(cut.length - 1)
    return cut.length === MAX_TEXT && last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
  }

  /** The report's known fields of the right type; null when it is not a report. */
  const reportOf = (data) => {
    if (data === null || typeof data !== 'object' || data.kind !== 'media') return null
    const out = { kind: 'media' }
    for (const key of ['title', 'artist', 'album']) {
      if (typeof data[key] === 'string') out[key] = clip(data[key])
    }
    if (data.artwork === null || (typeof data.artwork === 'string' && data.artwork.length <= MAX_ARTWORK)) out.artwork = data.artwork
    if (typeof data.playing === 'boolean') out.playing = data.playing
    for (const key of ['position', 'duration', 'rate', 'readAt']) {
      if (number(data[key])) out[key] = data[key]
    }
    if (Array.isArray(data.actions)) out.actions = ACTIONS.filter((a) => data.actions.includes(a))
    return out
  }

  document.addEventListener(EVENT, (e) => {
    const raw = e.detail
    if (typeof raw !== 'string' || raw.length > MAX_DETAIL) return
    let data
    try {
      data = JSON.parse(raw)
    } catch {
      return
    }
    const report = reportOf(data)
    if (report) offer(report)
  })

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (!alive() || sender?.id !== chrome.runtime.id) return
    if (message === null || typeof message !== 'object') return
    // The worker asks whether the document it followed still runs this relay (a manual send is
    // dropped once it does not). The answer carries nothing from the page.
    if (message.type === 'fremmusic.ping') {
      try {
        respond({ ok: true })
      } catch {
        // the worker stopped listening
      }
      return
    }
    if (message.type !== 'fremmusic.command') return
    const action = message.action
    if (!ACTIONS.includes(action)) return
    const command = { action }
    if (action === 'seek') {
      if (!number(message.position) || message.position < 0) return
      command.position = message.position
    }
    try {
      document.dispatchEvent(new CustomEvent(CMD, { detail: JSON.stringify(command) }))
    } catch {
      // the page is going away
    }
  })
})()
