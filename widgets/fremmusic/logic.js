/**
 * Fremmusic's decisions, kept out of index.html so they can be unit tested on their own: where the
 * shown track is now, how a time reads, which buttons show, which state the snapshots put on
 * screen and which cover goes with the track. A plain script, loaded with a <script> tag in the
 * widget and evaluated against a scope object in the test.
 */
;(function (root) {
  'use strict'

  function isNum(v) {
    return typeof v === 'number' && isFinite(v)
  }

  /**
   * The track's position at `nowMs`, in seconds: the tab's last reading, moved on by the time since
   * it was read at the playback rate while playing, and kept within [0, duration]. Null when the
   * tab gave no position. The tab reports at most once a second; this fills in between.
   */
  function positionAt(track, nowMs) {
    if (!track || typeof track !== 'object' || !isNum(track.position)) return null
    var pos = track.position
    if (track.playing === true && isNum(track.readAt) && isNum(nowMs)) {
      var rate = isNum(track.rate) && track.rate >= 0 ? track.rate : 1
      pos += Math.max(0, nowMs - track.readAt) / 1000 * rate
    }
    if (isNum(track.duration) && track.duration > 0) pos = Math.min(pos, track.duration)
    return Math.max(0, pos)
  }

  function pad(n) { return (n < 10 ? '0' : '') + n }

  /** `m:ss`, or `h:mm:ss` from an hour; anything that is not a time reads 0:00. */
  function formatTime(seconds) {
    var s = isNum(seconds) && seconds > 0 ? Math.floor(seconds) : 0
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60
    return h > 0 ? h + ':' + pad(m) + ':' + pad(sec) : m + ':' + pad(sec)
  }

  /**
   * The buttons to draw, in order: previous, play or pause, next — each only if the site supports
   * it. Pause while playing when the site can pause; play otherwise, when it can play.
   */
  function visibleButtons(actions, playing) {
    var has = {}
    if (Array.isArray(actions)) actions.forEach(function (a) { has[a] = true })
    var out = []
    if (has.previous) out.push('previous')
    if (playing && has.pause) out.push('pause')
    else if (has.play) out.push('play')
    if (has.next) out.push('next')
    return out
  }

  /**
   * One of 'loading', 'track' (something to show), 'nothing' (a browser has linked, nothing
   * playing), 'offline' (paired, but no browser has connected since Fremkit started) or
   * 'unpaired' (no extension paired). `music` is the `companion:music` snapshot, `companion` the
   * `companion` one, which alone knows whether an extension is paired — as Fremplay reads it.
   */
  function stateOf(music, companion) {
    if (!music || typeof music !== 'object') return 'loading'
    if (music.track && typeof music.track === 'object') return 'track'
    if (music.linked === true) return 'nothing'
    if (!companion || typeof companion !== 'object') return 'loading'
    var ext = companion.extensions || {}
    return ext.paired > 0 ? 'offline' : 'unpaired'
  }

  /**
   * The cover to draw for the track: the `companion:music:cover` artwork only when it carries the
   * track's own `coverKey`, so the previous track's cover never flashes on the next one. Null for
   * the placeholder.
   */
  function coverOf(track, cover) {
    if (!track || typeof track.coverKey !== 'string' || !cover) return null
    if (cover.key !== track.coverKey) return null
    var art = cover.artwork
    return typeof art === 'string' && art.indexOf('data:image/') === 0 ? art : null
  }

  /** The seconds a tap at `fraction` of the bar seeks to; null when the site cannot seek there. */
  function seekTo(track, fraction) {
    if (!track || !Array.isArray(track.actions) || track.actions.indexOf('seek') < 0) return null
    if (!isNum(track.duration) || !(track.duration > 0) || !isNum(fraction)) return null
    return Math.min(1, Math.max(0, fraction)) * track.duration
  }

  /**
   * Whether this frame is drawn on this Mac: a paired device's page comes over the pinned TLS
   * listener (https), this Mac's over plain loopback http. The hub refuses the music channels to
   * a paired device, so there the widget says where it shows rather than wait (as Fremdev does).
   */
  function onMac(loc) {
    return !!loc && loc.protocol !== 'https:'
  }

  root.FremkitFremmusic = {
    positionAt: positionAt,
    formatTime: formatTime,
    visibleButtons: visibleButtons,
    stateOf: stateOf,
    coverOf: coverOf,
    seekTo: seekTo,
    onMac: onMac
  }
})(globalThis)
