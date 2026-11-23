// Fremmusic in the service worker: which tabs are followed, which one the Edge shows, and the
// `music.state` sent to Fremkit. worker.js owns the socket and only wires this in
// (`createFremmusic` below).
//
// A tab is followed in one of two ways, both the user's choice:
// - a manual send from the popup (`sendTab`): the popup's click is the activeTab grant, the relay
//   and the hook go into the tab's top frame, and the tab is followed until its document goes (a
//   reload or another page ends the grant and the scripts with it) or it closes;
// - a listed host (`chrome.storage.local.fremmusic.hosts`, lib/musichosts.js), whose origins the user
//   granted: the scripts are registered there at document_start, and its tabs are followed across
//   loads.
// Incognito tabs are never followed. The tab Fremplay shares is followed but never shown.
//
// Where the events come from: fremmusic/hook.js (page world) → fremmusic/relay.js (isolated world) →
// `music.event`, whose tab, frame and incognito are Chrome's sender's, never the message's.
//
// State: `chrome.storage.local.fremmusic = { on?, hosts }` (absent `on` = on; the options page and
// the popup edit the hosts), `chrome.storage.session.fremmusicTabs = { [tabId]: { manual, incognito,
// startedAt, track, frameId, documentId, frames } }` (a restarted worker keeps its tabs; `documentId`
// is the top frame's document; `frames` holds each frame's track, oldest report first, and `track`
// and `frameId` are the one shown: the last playing, else the last), `chrome.storage.session.fremmusicExpect` (an
// *Always show this site* announced before Chrome's prompt) and
// `chrome.storage.session.fremmusicSupport` for the popup. Nothing is sent unless this socket's
// `ready` said `modules.fremmusic`.

import { FREMKIT_EXCLUDES, inOrigins, isFremkitUrl } from './lib/devhosts.js'
import { chooseShown, MUSIC_ACTIONS, normalizeTrack, startedAtAfter } from './lib/music.js'
import { hostOfUrl, matchesHost, parseMusicHost } from './lib/musichosts.js'
import * as protocol from './lib/protocol.js'

const RELAY_ID = 'fremmusic-relay'
const HOOK_ID = 'fremmusic-hook'
const RELAY_JS = 'fremmusic/relay.js'
const HOOK_JS = 'fremmusic/hook.js'
/** A change of the position alone goes out at most this often. */
const POSITION_MS = 1_000
/** The frames of one tab whose tracks are kept: a page with more players than that is not a music page. */
const MAX_FRAMES = 8
/** Keeps the worker, and so the socket, alive while a followed tab has a track; also the cue to reconnect. */
const PING_MS = 20_000
/** How long an *Always show this site* the popup announced (`expectGrant`) may wait for Chrome's prompt. */
const GRANT_MS = 60_000

const validId = (id) => Number.isInteger(id) && id >= 0
/** A document id as Chrome gives it (an opaque string), else undefined. */
const docId = (id) => (typeof id === 'string' && id.length > 0 && id.length <= 128 ? id : undefined)

/**
 * The popup's backstop for a manual send, run in the tab's top frame (isolated world, which sees the
 * page's media session and elements): whether the tab has anything to show. Reads nothing else.
 */
function probeMedia() {
  try {
    const session = navigator.mediaSession
    if (session && (session.metadata || session.playbackState === 'playing')) return true
  } catch { /* no media session here */ }
  try {
    for (const m of document.querySelectorAll('audio, video')) {
      if (!m.ended && (!m.paused || m.currentTime > 0)) return true
    }
  } catch { /* the page is going away */ }
  return false
}

/** The listed hosts, each parsed again (the storage is not trusted to hold only good ones), once each. */
function cleanHosts(list) {
  const out = []
  if (!Array.isArray(list)) return out
  for (const entry of list) {
    const pattern = parseMusicHost(entry?.pattern)?.pattern
    if (pattern && !out.some((e) => e.pattern === pattern)) out.push({ pattern, owned: entry.owned === true })
  }
  return out
}

/** The frame a tab shows, of `{ frameId, track }` oldest first: the last one playing, else the last; null for none. */
function shownFrame(frames) {
  for (let i = frames.length - 1; i >= 0; i--) if (frames[i].track.playing) return frames[i]
  return frames.length > 0 ? frames[frames.length - 1] : null
}

/** The wire track without what moves on its own while playing. */
const withoutPosition = (t) => (t ? { ...t, position: null, readAt: 0 } : t)

/**
 * `send(msg)` hands a message to the greeted socket (false when there is none). `wantSocket()` tells
 * the worker that `active()` may have changed, or that a page event came in; the worker throttles it.
 * `fremplayTabId()` is the tab Fremplay shares now, or null.
 */
export function createFremmusic({
  send,
  wantSocket,
  api = globalThis.chrome,
  storage = api.storage,
  now = Date.now,
  setTimer = setTimeout,
  every = setInterval,
  stopEvery = clearInterval,
  fremplayTabId = () => null,
}) {
  let on = false
  /** `{ pattern, owned }`, lib/musichosts.js's shape. */
  let hosts = []
  /** The listed hosts' origins the user granted, refreshed when a permission comes or goes. */
  let granted = []
  /** tabId (as a string key) → `{ manual, incognito, startedAt, track, frameId, documentId, frames }`. */
  let tabs = {}
  /** Whether this socket's `ready` said `modules.fremmusic`: false from a close until the next ready. */
  let support = false
  /** The last answer heard, from any socket (persisted for the popup): whether to want a socket at all. */
  let known = null
  /**
   * The wire track the server holds for this install, as JSON: 'null' after each `ready`, since the
   * server forgets an install's track when its socket closes.
   */
  let lastKey = 'null'
  let lastWire = null
  let lastSentAt = 0
  let held = false
  /**
   * The *Always show this site* the popup announced before asking Chrome (`expectGrant`):
   * `{ tabId, pattern, origins, owned, until }`, mirrored in `chrome.storage.session.fremmusicExpect`
   * so a worker stopped while the prompt is open still finishes it. Chrome's prompt may close the popup.
   */
  let expected = null
  let tickTimer = null
  let wasActive = false

  const patterns = () => hosts.map((h) => h.pattern)
  const listed = (url) => typeof url === 'string' && matchesHost(url, patterns()) && inOrigins(url, granted)
  const active = () => on && known !== false && Object.values(tabs).some((t) => t.track && !t.incognito)
  const modules = () => (on ? ['fremmusic'] : [])

  function save() {
    storage.session.set({ fremmusicTabs: tabs }).catch(() => undefined)
  }

  /** The track the Edge shows now, on the wire: the chosen tab's, with its id and `startedAt`. */
  function shownWire() {
    if (!on) return null
    const list = Object.entries(tabs).map(([key, t]) => ({ tabId: Number(key), incognito: t.incognito, startedAt: t.startedAt, track: t.track }))
    const shown = chooseShown(list, fremplayTabId())
    return shown ? { tabId: shown.tabId, startedAt: shown.startedAt, ...shown.track } : null
  }

  /**
   * Sends the shown track when it changed since the last one sent on this socket; a change of the
   * position alone waits until POSITION_MS after the last send, and then goes out as it is then.
   */
  function publish() {
    if (!support) return
    const wire = shownWire()
    const key = JSON.stringify(wire)
    if (key === lastKey) return
    const elapsed = now() - lastSentAt
    if (wire && lastWire && elapsed < POSITION_MS
      && JSON.stringify(withoutPosition(wire)) === JSON.stringify(withoutPosition(lastWire))) {
      if (!held) {
        held = true
        setTimer(() => {
          held = false
          publish()
        }, POSITION_MS - elapsed)
      }
      return
    }
    if (!send(protocol.musicState(wire))) return
    lastKey = key
    lastWire = wire
    lastSentAt = now()
  }

  /** Every 20 s while active: the keep-alive, and a chance for the socket to come back. */
  function tick() {
    if (support) send(protocol.ping())
    wantSocket()
  }

  /** After any change: the state goes out, the keep-alive and the socket follow `active()`. */
  function refresh({ event = false } = {}) {
    publish()
    const act = active()
    if (act && tickTimer === null) tickTimer = every(tick, PING_MS)
    if (!act && tickTimer !== null) {
      stopEvery(tickTimer)
      tickTimer = null
    }
    if (act !== wasActive || (act && event)) {
      wasActive = act
      wantSocket()
    }
  }

  function drop(tabId) {
    const key = String(tabId)
    if (!tabs[key]) return false
    delete tabs[key]
    return true
  }

  // --- scripts ------------------------------------------------------------------------------------

  async function readSaved() {
    const { fremmusic: saved } = await storage.local.get('fremmusic')
    return saved && typeof saved === 'object' ? saved : {}
  }

  async function refreshGranted() {
    const wanted = [...new Set(hosts.flatMap((h) => parseMusicHost(h.pattern)?.permissions ?? []))]
    const next = []
    for (const origin of wanted) {
      try {
        if (await api.permissions.contains({ origins: [origin] })) next.push(origin)
      } catch { /* not a pattern this browser takes */ }
    }
    granted = next
  }

  async function unregister() {
    try {
      const existing = await api.scripting.getRegisteredContentScripts({ ids: [RELAY_ID, HOOK_ID] })
      if (existing.length > 0) await api.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) })
    } catch { /* none registered */ }
  }

  /** The relay first, then the hook, on the granted origins of the listed hosts, in their frames too. */
  async function register() {
    await unregister()
    if (granted.length === 0) return
    const common = {
      matches: granted,
      excludeMatches: FREMKIT_EXCLUDES,
      runAt: 'document_start',
      allFrames: true,
      persistAcrossSessions: true,
    }
    await api.scripting.registerContentScripts([
      { id: RELAY_ID, js: [RELAY_JS], ...common },
      { id: HOOK_ID, js: [HOOK_JS], world: 'MAIN', ...common },
    ])
  }

  /** The relay, then the hook, into a tab's top frame (both skip themselves when already there). */
  async function inject(tabId) {
    const target = { tabId, frameIds: [0] }
    await api.scripting.executeScript({ target, files: [RELAY_JS] })
    await api.scripting.executeScript({ target, files: [HOOK_JS], world: 'MAIN' })
  }

  /** The listed hosts' tabs already open get the scripts now; never an incognito one. */
  async function injectOpen() {
    if (granted.length === 0) return
    let open = []
    try {
      open = await api.tabs.query({ url: granted })
    } catch {
      return
    }
    for (const t of open) {
      if (!validId(t.id) || t.incognito || !listed(t.url)) continue
      await inject(t.id).catch(() => undefined)
    }
  }

  /** The listed tabs whose page left the list (or closed) are no longer followed; manual ones stay. */
  async function dropOutside() {
    let open
    try {
      open = new Map((await api.tabs.query({})).map((t) => [String(t.id), t]))
    } catch {
      return false
    }
    let changed = false
    for (const [key, entry] of Object.entries(tabs)) {
      const t = open.get(key)
      if (!t || t.incognito || (!entry.manual && !listed(t.url))) changed = drop(key) || changed
    }
    return changed
  }

  // One registration at a time: a host saved while a permission lands must not race it.
  let queue = Promise.resolve()
  const serial = (fn) => {
    const run = queue.then(fn, fn)
    queue = run.catch(() => undefined)
    return run
  }

  const sync = ({ inject: injecting }) =>
    serial(async () => {
      if (!on) return unregister()
      await refreshGranted()
      if (await dropOutside()) save()
      await register()
      if (injecting) await injectOpen()
    })

  // A listed host's origin granted or taken back (the popup, the options page, Chrome's settings).
  api.permissions.onAdded.addListener(async (added) => {
    await loaded
    // The grant the popup announced: the host is listed here, the popup may be gone.
    if (await grantExpected(added?.origins)) return
    if (!on) return
    await sync({ inject: true })
    refresh()
  })
  api.permissions.onRemoved.addListener(async () => {
    await loaded
    if (!on) return
    await sync({ inject: false })
    refresh()
  })

  // --- boot ---------------------------------------------------------------------------------------

  /** The announced grant back from the session copy, rebuilt from its pattern; anything else is dropped. */
  function restoredExpect(e) {
    if (!e || typeof e !== 'object' || !validId(e.tabId) || typeof e.owned !== 'boolean') return null
    if (typeof e.until !== 'number' || !Number.isFinite(e.until)) return null
    const parsed = parseMusicHost(e.pattern)
    if (!parsed || parsed.pattern !== e.pattern) return null
    return { tabId: e.tabId, pattern: parsed.pattern, origins: parsed.permissions, owned: e.owned, until: e.until }
  }

  /** The announced grant, taken at once (so a grant and the popup's own message cannot both use it). */
  function takeExpected() {
    const e = expected
    expected = null
    if (e) storage.session.set({ fremmusicExpect: null }).catch(() => undefined)
    return e
  }

  /**
   * A grant landed: when it is the one announced, in time, and both origins are held, the tab's host
   * is listed with the `owned` the worker saw before the prompt. True when listed.
   */
  async function grantExpected(origins) {
    const e = expected
    if (!e || !Array.isArray(origins) || !e.origins.some((o) => origins.includes(o))) return false
    if (now() > e.until) {
      takeExpected()
      return false
    }
    // One of the two origins only (the other may come in a later event): the announcement waits.
    const holds = await api.permissions.contains({ origins: e.origins }).catch(() => false)
    // Taken only if still the same one: the popup's own message may have used it meanwhile.
    if (!holds || expected !== e) return false
    takeExpected()
    return listHost(e.tabId, e.owned, e.pattern)
  }

  /**
   * Lists the tab's exact host (once), `owned` when Fremmusic itself asked for its origins, and keeps
   * the tab. False when the tab or its host cannot be listed (incognito, localhost, a public suffix…),
   * or when it is no longer on `pattern` (given for an announced grant: the tab may have moved).
   */
  async function listHost(tabId, owned, pattern = null) {
    if (!validId(tabId)) return false
    const tab = await api.tabs.get(tabId).catch(() => null)
    if (!tab || tab.incognito) return false
    const host = parseMusicHost(hostOfUrl(tab.url) ?? '')?.pattern
    if (!host || (pattern !== null && host !== pattern)) return false
    const saved = await readSaved()
    const list = cleanHosts(saved.hosts)
    // A host already listed keeps its entry: the first grant decided `owned`, and a later one
    // (whose origins were then already granted) says false anyway.
    if (!list.some((h) => h.pattern === host)) list.push({ pattern: host, owned: owned === true })
    hosts = list
    await storage.local.set({ fremmusic: { ...saved, hosts: list } })
    if (on) await sync({ inject: true })
    const entry = tabs[String(tabId)]
    if (entry && listed(tab.url)) entry.manual = false
    save()
    refresh()
    return true
  }

  /** Only well-formed rows come back, their tracks bounded again: the session copy is not trusted to be ours. */
  function restoredTabs(saved) {
    const out = {}
    if (!saved || typeof saved !== 'object') return out
    const trackOf = (t) => (t && typeof t === 'object' ? normalizeTrack(t, t.host) : null)
    for (const [key, e] of Object.entries(saved)) {
      if (!validId(Number(key)) || String(Number(key)) !== key || !e || typeof e !== 'object' || e.incognito !== false) continue
      const frameId = validId(e.frameId) ? e.frameId : 0
      let frames = []
      if (Array.isArray(e.frames)) {
        for (const f of e.frames) {
          const track = validId(f?.frameId) ? trackOf(f.track) : null
          if (track && !frames.some((g) => g.frameId === f.frameId)) frames.push({ frameId: f.frameId, track })
        }
        frames = frames.slice(-MAX_FRAMES)
      } else {
        const track = trackOf(e.track)
        if (track) frames = [{ frameId, track }]
      }
      const shown = shownFrame(frames)
      out[key] = {
        manual: e.manual === true,
        incognito: false,
        startedAt: typeof e.startedAt === 'number' && Number.isFinite(e.startedAt) && e.startedAt >= 0 ? e.startedAt : now(),
        track: shown?.track ?? null,
        frameId: shown?.frameId ?? frameId,
        documentId: docId(e.documentId),
        frames,
      }
    }
    return out
  }

  const loaded = (async () => {
    const saved = await readSaved()
    const session = await storage.session.get(['fremmusicTabs', 'fremmusicSupport', 'fremmusicExpect'])
    expected = restoredExpect(session.fremmusicExpect)
    on = saved.on !== false
    hosts = cleanHosts(saved.hosts)
    if (known === null && typeof session.fremmusicSupport === 'boolean') known = session.fremmusicSupport
    tabs = on ? restoredTabs(session.fremmusicTabs) : {}
    if (!on) {
      // Off, nothing may be left registered or kept.
      await serial(unregister)
      save()
      return
    }
    // An ordinary restart of the worker: the pages' scripts are still alive, nothing to inject. The
    // tabs closed or moved away while it was stopped lose their rows (dropOutside).
    await sync({ inject: false })
    save()
  })().catch(() => undefined).then(() => refresh())

  // Installed, updated or reloaded: Chrome orphaned every content script it had injected, so the
  // listed tabs already open get the scripts again (the hook stands aside for the previous one).
  api.runtime.onInstalled?.addListener(async () => {
    await loaded
    if (on) await sync({ inject: true }).catch(() => undefined)
  })

  // --- what the worker calls ----------------------------------------------------------------------

  return {
    modules,
    active,

    /** The popup's switch: on. */
    async on() {
      await loaded
      if (on) return
      const saved = await readSaved()
      hosts = cleanHosts(saved.hosts)
      on = true
      await storage.local.set({ fremmusic: { ...saved, on: true } })
      await sync({ inject: true })
      refresh()
    },

    /** The popup's switch: off. Nothing registered, nothing followed; the list and grants stay. */
    async off() {
      await loaded
      const saved = await readSaved()
      on = false
      await storage.local.set({ fremmusic: { ...saved, on: false } })
      await sync({ inject: false })
      tabs = {}
      save()
      refresh()
    },

    /** The options page or the popup changed the list: scripts where it now applies, no tab where it no longer does. */
    async hostsChanged() {
      await loaded
      hosts = cleanHosts((await readSaved()).hosts)
      if (on) await sync({ inject: true })
      refresh()
    },

    /**
     * The popup's *Show on the Edge*: the relay and the hook into the tab's top frame (the popup's
     * click granted activeTab), and the tab followed until its document goes. Never an incognito
     * tab, nor one of Fremkit's own pages (the scripts are never registered there either).
     */
    async sendTab(tabId) {
      await loaded
      if (!on || !validId(tabId)) return 'error'
      const tab = await api.tabs.get(tabId).catch(() => null)
      if (!tab || tab.incognito || isFremkitUrl(tab.url)) return 'error'
      let documentId
      try {
        const [probe] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: probeMedia })
        if (probe?.result !== true) return 'nomedia'
        documentId = docId(probe.documentId)
      } catch {
        return 'error'
      }
      const key = String(tabId)
      const fresh = !tabs[key]
      // Followed before the scripts run, so their first report is taken. The document is the one a
      // manual send follows: it is dropped once that document no longer runs the relay.
      if (fresh) tabs[key] = { manual: !listed(tab.url), incognito: false, startedAt: now(), track: null, frameId: 0, documentId, frames: [] }
      else if (documentId) tabs[key].documentId = documentId
      try {
        await inject(tabId)
      } catch {
        if (fresh) drop(tabId)
        return 'error'
      }
      save()
      refresh()
      return 'ok'
    },

    /**
     * The popup's *Always show this site*, after it obtained the host's permission: the tab's exact
     * host listed (once), `owned` when Fremmusic itself asked for its origins, and the tab kept.
     * False when the tab or its host cannot be listed (incognito, localhost, a public suffix…).
     */
    async alwaysShow(tabId, owned) {
      await loaded
      // Announced first (`expectGrant`): the announced `owned`, read before the prompt, wins over the
      // one read at the click, and the announcement is used up so its grant does not list the host a
      // second time.
      const e = expected?.tabId === tabId && now() <= expected.until ? takeExpected() : null
      return listHost(tabId, e ? e.owned : owned, e ? e.pattern : null)
    },

    /** The popup heard Chrome's prompt refused: the announcement for that tab is dropped. */
    async cancelGrant(tabId) {
      await loaded
      if (expected?.tabId === tabId) takeExpected()
    },

    /**
     * The popup is about to ask Chrome for the tab's exact host. Chrome's prompt may close the popup
     * before it can say `fremmusicAlways`, so a grant of those origins within GRANT_MS lists the host
     * here. `owned` (whether the origins were not granted yet) is the popup's, read when it opened:
     * a worker woken by this message may only get to read them once a fast Allow has granted them.
     * Read here only when the popup sends none.
     */
    async expectGrant(tabId, owned) {
      await loaded
      if (!validId(tabId)) return
      const tab = await api.tabs.get(tabId).catch(() => null)
      if (!tab || tab.incognito) return
      const parsed = parseMusicHost(hostOfUrl(tab.url) ?? '')
      if (!parsed) return
      let mine = typeof owned === 'boolean' ? owned : undefined
      if (mine === undefined) {
        try {
          mine = !(await api.permissions.contains({ origins: parsed.permissions }))
        } catch {
          return
        }
      }
      expected = { tabId, pattern: parsed.pattern, origins: parsed.permissions, owned: mine, until: now() + GRANT_MS }
      await storage.session.set({ fremmusicExpect: expected }).catch(() => undefined)
    },

    /** The server's `ready`: whether it speaks Fremmusic; the state goes out again (it forgot it on close). */
    onReady(ready) {
      support = ready?.modules?.fremmusic === true
      known = support
      lastKey = 'null'
      lastWire = null
      storage.session.set({ fremmusicSupport: support }).catch(() => undefined)
      void loaded.then(() => {
        refresh()
        // Whatever the answer, the worker decides whether the socket is still wanted.
        wantSocket()
      })
    },

    /** The socket closed: nothing is sent until the next one's `ready`, and then the state again. */
    socketClosed() {
      support = false
      lastKey = 'null'
      lastWire = null
    },

    /** Fremplay's share started or ended: the shown tab may change. */
    recheck() {
      if (on) publish()
    },

    /** `music.command`: only for a tab this install follows, in the frame whose track it shows. */
    async onServer(msg) {
      await loaded
      if (!on || msg?.type !== 'music.command' || !validId(msg.tabId)) return
      const entry = tabs[String(msg.tabId)]
      if (!entry) return
      if (msg.action === 'focus') {
        const tab = await api.tabs.get(msg.tabId).catch(() => null)
        if (!tab) return
        await api.tabs.update(tab.id, { active: true }).catch(() => undefined)
        if (validId(tab.windowId)) await api.windows.update(tab.windowId, { focused: true }).catch(() => undefined)
        return
      }
      if (!MUSIC_ACTIONS.includes(msg.action)) return
      const command = { type: 'fremmusic.command', action: msg.action }
      if (msg.action === 'seek') {
        if (typeof msg.position !== 'number' || !Number.isFinite(msg.position) || msg.position < 0) return
        command.position = msg.position
      }
      await api.tabs.sendMessage(msg.tabId, command, { frameId: entry.frameId }).catch(() => undefined)
    },

    /**
     * A `music.event` from a page's relay: taken only from this extension's content script, in a tab
     * this install follows (a manual send's top frame) or on a listed host; never from an incognito
     * tab. The tab, the frame and the host are Chrome's sender's.
     */
    async onPageEvent(msg, sender) {
      await loaded
      if (!on || !sender || sender.id !== api.runtime.id) return
      const tab = sender.tab
      if (!tab || !validId(tab.id) || tab.incognito !== false || !validId(sender.frameId)) return
      const key = String(tab.id)
      let entry = tabs[key]
      const documentId = sender.frameId === 0 ? docId(sender.documentId) : undefined
      // The top frame reports from another document than the one sent by hand: that one is gone
      // (a new document runs the relay only when its host is listed, which the checks below take).
      if (entry?.manual && documentId && entry.documentId && documentId !== entry.documentId) {
        drop(tab.id)
        entry = undefined
        save()
        refresh()
      }
      const frameUrl = typeof sender.url === 'string' ? sender.url : tab.url
      const byHand = entry?.manual === true && sender.frameId === 0
      if (!byHand && !(listed(tab.url) && listed(frameUrl))) return
      const track = normalizeTrack(msg, hostOfUrl(frameUrl) ?? '')
      // Each frame keeps its own track: a frame's report never hides another frame's playing one.
      // A new top document (a listed tab reloaded) took the old one's frames with it.
      const newDocument = sender.frameId === 0 && documentId && entry?.documentId && documentId !== entry.documentId
      let frames = entry && !newDocument ? entry.frames.filter((f) => f.frameId !== sender.frameId) : []
      if (track) frames.push({ frameId: sender.frameId, track })
      frames = frames.slice(-MAX_FRAMES)
      const shown = shownFrame(frames)
      const prev = entry?.track ? { playing: entry.track.playing, startedAt: entry.startedAt } : null
      tabs[key] = {
        manual: entry?.manual === true,
        incognito: false,
        startedAt: shown ? startedAtAfter(prev, shown.track, now()) : (entry?.startedAt ?? now()),
        track: shown?.track ?? null,
        frameId: shown?.frameId ?? sender.frameId,
        documentId: documentId ?? entry?.documentId,
        frames,
      }
      save()
      refresh({ event: true })
    },

    async onTabRemoved(tabId) {
      await loaded
      if (!drop(tabId)) return
      save()
      refresh()
    },

    /**
     * A manual tab goes with its document, and only that: Chrome reports a pushState route change
     * (a music site's next track) as `loading` then `complete` too, so `loading` alone decides
     * nothing. The followed document is asked whether it still runs the relay on a `loading` that
     * carries a URL (a same-document change answers; a committed cross-document navigation has
     * already lost the old document, so its track does not linger until, or without, a `complete`)
     * and again on `complete`; the tab is dropped when it does not answer. A listed tab stays across
     * loads while its page stays on the list.
     */
    async onTabUpdated(tabId, change, tab) {
      await loaded
      const key = String(tabId)
      const entry = tabs[key]
      if (!entry || !change) return
      if (entry.manual) {
        const asks = change.status === 'complete' || (change.status === 'loading' && typeof change.url === 'string')
        if (!asks) return
        const target = entry.documentId ? { documentId: entry.documentId } : { frameId: 0 }
        const alive = await api.tabs.sendMessage(tabId, { type: 'fremmusic.ping' }, target).then((a) => a?.ok === true, () => false)
        // Dropped, replaced or listed meanwhile: not this check's to decide. A page event that came
        // in during the ping replaces the entry, so a dead verdict is skipped on purpose then: a dead
        // document sends no event, and a new document's top-frame event already dropped the tab by
        // its documentId (onPageEvent).
        if (alive || tabs[key] !== entry || !entry.manual) return
      } else {
        const url = typeof change.url === 'string' ? change.url : tab?.url
        if (!((change.url !== undefined || change.status === 'loading') && !listed(url))) return
      }
      drop(tabId)
      save()
      refresh()
    },
  }
}
