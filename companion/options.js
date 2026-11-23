// The options page: whether this browser is linked and under which name, unlinking, Fremdev's own
// development hosts, Fremmusic's music sites, the Fremplay and Fremdev shortcuts (changed on the
// browser's own shortcut page),
// and whether the Mac plays the screenshot sound after a Fremdev shot (off unless ticked).

import { localize, t } from './i18n.js'
import { parsePattern, releasableOrigins } from './lib/devhosts.js'
import { adoptOnDevRemoval, originsToRelease, parseMusicHost } from './lib/musichosts.js'

localize()

const $ = (id) => document.getElementById(id)
const ask = (type) => chrome.runtime.sendMessage({ target: 'worker', type }).catch(() => null)

let hostsBusy = false
let musicBusy = false

/** The worker reads it at each shot (worker.js `SHOT_SOUND_KEY`). */
const SHOT_SOUND_KEY = 'fremdevShotSound'

async function readFremdev() {
  const { fremdev } = await chrome.storage.local.get('fremdev')
  const saved = fremdev && typeof fremdev === 'object' ? fremdev : {}
  const patterns = Array.isArray(saved.patterns) ? saved.patterns.filter((p) => parsePattern(p)) : []
  return { saved, patterns }
}

async function savePatterns(saved, patterns) {
  await chrome.storage.local.set({ fremdev: { ...saved, patterns } })
  // The worker registers the scripts where the patterns now apply and drops the rows elsewhere.
  await ask('fremdevPatterns')
}

/** Fremmusic's saved state and its hosts, each parsed again and listed once (lib/musichosts.js shape). */
async function readFremmusic() {
  const { fremmusic } = await chrome.storage.local.get('fremmusic')
  const saved = fremmusic && typeof fremmusic === 'object' ? fremmusic : {}
  const hosts = []
  for (const entry of Array.isArray(saved.hosts) ? saved.hosts : []) {
    const pattern = parseMusicHost(entry?.pattern)?.pattern
    if (pattern && !hosts.some((h) => h.pattern === pattern)) hosts.push({ pattern, owned: entry.owned === true })
  }
  return { saved, hosts }
}

async function saveMusicHosts(saved, hosts) {
  await chrome.storage.local.set({ fremmusic: { ...saved, hosts } })
  // The worker registers the scripts where the hosts now apply and stops following tabs elsewhere.
  await ask('fremmusicHosts')
}

function showMusicHostError(key) {
  $('musichosterror').hidden = !key
  $('musichosterror').textContent = key ? t(key) : ''
}

function renderMusicHosts(hosts) {
  const list = $('musichosts')
  list.replaceChildren()
  for (const { pattern } of hosts) {
    const li = document.createElement('li')
    const code = document.createElement('code')
    code.textContent = pattern
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'ghost'
    remove.textContent = t('optMusicHostRemove')
    remove.setAttribute('aria-label', t('optMusicHostRemoveLabel', pattern))
    remove.disabled = musicBusy
    remove.addEventListener('click', () => removeMusicHost(pattern))
    li.append(code, remove)
    list.append(li)
  }
  list.hidden = hosts.length === 0
  $('musichostsnone').hidden = hosts.length > 0
  $('addmusicbutton').disabled = musicBusy
}

function showHostError(key) {
  $('hosterror').hidden = !key
  $('hosterror').textContent = key ? t(key) : ''
}

function renderHosts(patterns) {
  const list = $('devhosts')
  list.replaceChildren()
  for (const pattern of patterns) {
    const li = document.createElement('li')
    const code = document.createElement('code')
    code.textContent = pattern
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'ghost'
    remove.textContent = t('optDevHostRemove')
    remove.setAttribute('aria-label', t('optDevHostRemoveLabel', pattern))
    remove.disabled = hostsBusy
    remove.addEventListener('click', () => removeHost(pattern))
    li.append(code, remove)
    list.append(li)
  }
  list.hidden = patterns.length === 0
  $('devhostsnone').hidden = patterns.length > 0
  $('addbutton').disabled = hostsBusy
}

async function render() {
  const local = await chrome.storage.local.get(['token', 'name', 'revoked', SHOT_SOUND_KEY])
  const { link } = await chrome.storage.session.get('link')
  const paired = Boolean(local.token)
  $('paired').hidden = !paired
  $('paired').textContent = paired ? t('optPairedAs', local.name || 'Chrome') : ''
  $('rename').hidden = !paired
  $('unpaired').hidden = paired
  $('unpair').hidden = !paired
  $('unpairhint').hidden = !paired
  const [cls, label] = !paired
    ? local.revoked ? ['ko', t('linkRevoked')] : ['', t('linkUnpaired')]
    : link === 'ok' ? ['ok', t('linkOk')] : link === 'unreachable' ? ['ko', t('linkUnreachable')] : ['wait', t('linkConnecting')]
  $('link').className = `pill ${cls}`
  $('linktext').textContent = label

  renderHosts((await readFremdev()).patterns)
  renderMusicHosts((await readFremmusic()).hosts)

  const commands = await chrome.commands.getAll()
  showShortcut($('hint'), commands.find((c) => c.name === 'fremplay-toggle')?.shortcut)
  showShortcut($('shothint'), commands.find((c) => c.name === 'fremdev-shot')?.shortcut)
  $('shotsound').checked = local[SHOT_SOUND_KEY] === true
}

/** A command's keys as `kbd`s, or the note that it has none. */
function showShortcut(hint, shortcut) {
  hint.replaceChildren()
  if (!shortcut) hint.textContent = t('shortcutNone')
  else {
    for (const key of shortcut.includes('+') ? shortcut.split('+') : [...shortcut]) {
      const kbd = document.createElement('kbd')
      kbd.textContent = key
      hint.append(kbd)
    }
  }
}

$('unpair').addEventListener('click', async () => {
  $('unpair').disabled = true
  await chrome.runtime.sendMessage({ target: 'worker', type: 'unpair' }).catch(() => null)
  $('unpair').disabled = false
  render()
})

$('addhost').addEventListener('submit', (e) => {
  e.preventDefault()
  if (hostsBusy) return
  const parsed = parsePattern($('newhost').value)
  if (!parsed) return showHostError('optDevHostInvalid')
  showHostError(null)
  // Asked within the submit: the browser takes a permission request only from the user's gesture.
  const asked = chrome.permissions.request({ origins: parsed.permissions })
  hostsBusy = true
  render()
  asked
    .then(
      async (granted) => {
        if (!granted) return showHostError('fremdevNeedsAccess')
        const { saved, patterns } = await readFremdev()
        if (!patterns.includes(parsed.pattern)) await savePatterns(saved, [...patterns, parsed.pattern])
        $('newhost').value = ''
      },
      () => showHostError('fremdevNeedsAccess'),
    )
    .finally(() => {
      hostsBusy = false
      render()
    })
})

async function removeHost(pattern) {
  if (hostsBusy) return
  hostsBusy = true
  showHostError(null)
  render()
  try {
    const { saved, patterns } = await readFremdev()
    const rest = patterns.filter((p) => p !== pattern)
    await savePatterns(saved, rest)
    // Its origin goes back unless another pattern still needs it (`*-dev.example.com` and
    // `*-qa.example.com` share `*.example.com`'s origins), a music site does (Fremmusic's list), it
    // covers another grant (a Fremplay player's), or it is one the extension keeps
    // (lib/devhosts.js `releasableOrigins`).
    const { origins: held = [] } = await chrome.permissions.getAll()
    const { saved: musicSaved, hosts: music } = await readFremmusic()
    const release = releasableOrigins(pattern, [...rest, ...music.map((h) => h.pattern)], held)
    // Kept only for a music site that did not ask for them: it owns them now, so removing it later
    // gives them back (lib/musichosts.js `adoptOnDevRemoval`).
    const adopted = release ? music : adoptOnDevRemoval(pattern, rest, held, music)
    if (adopted.some((h, i) => h.owned !== music[i].owned)) await chrome.storage.local.set({ fremmusic: { ...musicSaved, hosts: adopted } })
    // A failed removal is left alone on purpose: the pattern is already gone, so Fremdev no longer
    // watches that host, and the leftover grant shows in Chrome's site settings for the user to drop.
    if (release) await chrome.permissions.remove({ origins: release }).catch(() => false)
  } finally {
    hostsBusy = false
    render()
  }
}

$('addmusichost').addEventListener('submit', (e) => {
  e.preventDefault()
  if (musicBusy) return
  const parsed = parseMusicHost($('newmusichost').value)
  if (!parsed) return showMusicHostError('optMusicHostInvalid')
  showMusicHostError(null)
  // Both asked within the submit, `contains` first: Chrome answers them in order, so `had` is the
  // state before this request. `owned` (not granted before) is what lets Remove give them back.
  const had = chrome.permissions.contains({ origins: parsed.permissions })
  const asked = chrome.permissions.request({ origins: parsed.permissions })
  musicBusy = true
  render()
  Promise.all([had, asked])
    .then(
      async ([held, granted]) => {
        if (!granted) return showMusicHostError('fremmusicNeedsAccess')
        const { saved, hosts } = await readFremmusic()
        // A host already listed keeps its entry: the first grant decided `owned`.
        if (!hosts.some((h) => h.pattern === parsed.pattern)) await saveMusicHosts(saved, [...hosts, { pattern: parsed.pattern, owned: !held }])
        $('newmusichost').value = ''
      },
      () => showMusicHostError('fremmusicNeedsAccess'),
    )
    .finally(() => {
      musicBusy = false
      render()
    })
})

async function removeMusicHost(pattern) {
  if (musicBusy) return
  musicBusy = true
  showMusicHostError(null)
  render()
  try {
    const { saved, hosts } = await readFremmusic()
    const entry = hosts.find((h) => h.pattern === pattern)
    const rest = hosts.filter((h) => h.pattern !== pattern)
    // Given back only when Fremmusic asked for them and no other music site or Fremdev pattern still
    // covers them (lib/musichosts.js `originsToRelease`). A failed removal is left alone, as for
    // Fremdev: the site leaves the list anyway, and the grant shows in Chrome's site settings.
    const release = originsToRelease(entry, rest, (await readFremdev()).patterns)
    if (release.length > 0) await chrome.permissions.remove({ origins: release }).catch(() => false)
    await saveMusicHosts(saved, rest)
  } finally {
    musicBusy = false
    render()
  }
}

$('shotsound').addEventListener('change', (e) => {
  void chrome.storage.local.set({ [SHOT_SOUND_KEY]: e.target.checked === true })
})

// A page cannot link to chrome://; the tabs API may open it.
$('shortcuts').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }))

chrome.storage.onChanged.addListener(() => render())
window.addEventListener('focus', () => render())
render()
