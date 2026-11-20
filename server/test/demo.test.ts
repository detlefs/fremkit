import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { FastifyInstance } from 'fastify'

/**
 * Demo mode must never construct a real provider: each of them is replaced by a spy that throws,
 * so building a demo app proves none is called, and building a normal one proves the spies are
 * wired (it fails).
 */
const boom = (name: string) => vi.fn(() => { throw new Error(`real provider constructed in demo mode: ${name}`) })
const spies = vi.hoisted(() => ({} as Record<string, ReturnType<typeof vi.fn>>))
function spy(name: string): ReturnType<typeof vi.fn> {
  spies[name] ??= boom(name)
  return spies[name]
}
/** What each build handed the companion: a demo's clipboards must be the demo's own. */
const companionOpts = vi.hoisted(() => [] as Array<Record<string, unknown>>)
vi.mock('../src/companion/index.js', async (orig) => {
  const real = await orig<typeof import('../src/companion/index.js')>()
  return {
    ...real,
    createCompanion: (opts: Parameters<typeof real.createCompanion>[0]) => {
      companionOpts.push(opts as unknown as Record<string, unknown>)
      return real.createCompanion(opts)
    },
  }
})
vi.mock('../src/providers/system.js', async (orig) => ({ ...(await orig<object>()), createSystemProvider: spy('system') }))
vi.mock('../src/claude/providers.js', async (orig) => ({
  ...(await orig<object>()),
  createClaudeSessionsProvider: spy('claude-sessions'),
  createClaudeUsageProvider: spy('claude-usage'),
  createClaudeAccountProvider: spy('claude-account'),
}))
vi.mock('../src/claude/identity.js', async (orig) => ({
  ...(await orig<object>()),
  createClaudeIdentityProvider: spy('claude-identity'),
}))
vi.mock('../src/providers/codex.js', async (orig) => ({ ...(await orig<object>()), createCodexProvider: spy('codex') }))
vi.mock('../src/dock/provider.js', async (orig) => ({ ...(await orig<object>()), createDockProvider: spy('dock') }))
vi.mock('../src/providers/disk-map.js', async (orig) => ({ ...(await orig<object>()), createDiskMapProvider: spy('disk-map') }))
vi.mock('../src/gifs/provider.js', async (orig) => ({ ...(await orig<object>()), createGifBoardProvider: spy('gif-board') }))
// Every GifStore the app builds, and every DNS lookup made to judge a host: a demo makes none.
const gifStores = vi.hoisted(() => [] as unknown[])
const lookups = vi.hoisted(() => [] as string[])
vi.mock('../src/gifs/store.js', async (orig) => {
  const mod = await orig<typeof import('../src/gifs/store.js')>()
  class RecordedGifStore extends mod.GifStore {
    constructor(...args: ConstructorParameters<typeof mod.GifStore>) { super(...args); gifStores.push(this) }
  }
  return { ...mod, GifStore: RecordedGifStore }
})
vi.mock('../src/net/private.js', async (orig) => {
  const mod = await orig<typeof import('../src/net/private.js')>()
  return { ...mod, resolvesToPrivate: (host: string, ...rest: unknown[]) => { lookups.push(host); return (mod.resolvesToPrivate as (...a: unknown[]) => Promise<boolean>)(host, ...rest) } }
})
vi.mock('../src/providers/shortcuts.js', async (orig) => ({ ...(await orig<object>()), createShortcutsProvider: spy('shortcuts') }))
vi.mock('../src/providers/service-status.js', async (orig) => ({ ...(await orig<object>()), createServiceStatusProvider: spy('service-status') }))
vi.mock('../src/companion/servers/provider.js', async (orig) => ({ ...(await orig<object>()), createServersProvider: spy('companion-servers') }))
vi.mock('../src/brightness/provider.js', async (orig) => ({ ...(await orig<object>()), createBrightnessProvider: spy('brightness') }))
vi.mock('../src/providers/calendar.js', async (orig) => ({ ...(await orig<object>()), createCalendarProvider: spy('calendar') }))
vi.mock('../src/apps/icons.js', async (orig) => ({ ...(await orig<object>()), AppIcons: spy('app-icons') }))
/** The real network's other door, beside the DNS lookups in `lookups`: a demo's cover cache goes through neither. */
const fetched = vi.hoisted(() => [] as string[])
vi.mock('../src/net/pinned.js', async (orig) => ({
  ...(await orig<object>()),
  publicFetch: async (input: string | URL) => { fetched.push(String(input)); throw new Error('the real network, in a test') },
}))
vi.mock('../src/secrets/keychain.js', async (orig) => ({ ...(await orig<object>()), KeychainSecretStore: spy('keychain') }))

const { buildApp } = await import('../src/app.js')
const { createDemoProviders } = await import('../src/demo/providers.js')
const { demoConfig, prepareDemoDataDir, DEMO_MARKER, DemoDataDirError, DEMO_LEAVES_OUT } = await import('../src/demo/seed.js')
const { demoPublicFetch } = await import('../src/demo/fetch.js')
const { demoConnectionFetch } = await import('../src/demo/declared.js')
const { demoConnectionTypes } = await import('../src/demo/connections.js')
const { defaultConnectionTypes } = await import('../src/connections/types/index.js')
const { ConfigSchema } = await import('../src/config/schema.js')
const { errorCode } = await import('../src/providers/registry.js')

const WIDGETS = resolve(import.meta.dirname, '..', '..', 'widgets')
const { COMPANION_CHANNEL } = await import('../src/companion/provider.js')
const { COMPANION_MUSIC_CHANNEL, COMPANION_MUSIC_COVER_CHANNEL } = await import('../src/companion/music.js')
/**
 * Channels `createCompanion` registers in every mode, the demo included, rather than
 * `createDemoProviders`: the music ones act out a demo track there (`createMusicProvider({ demo })`),
 * and `companion` says no extension is paired.
 */
const COMPANION_SERVED: readonly string[] = [COMPANION_CHANNEL, COMPANION_MUSIC_CHANNEL, COMPANION_MUSIC_COVER_CHANNEL]
let dir: string
let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
  if (dir) await rm(dir, { recursive: true, force: true })
})

async function demoApp(): Promise<FastifyInstance> {
  dir = await mkdtemp(join(tmpdir(), 'fremkit-demo-test-'))
  const { dir: dataDir } = await prepareDemoDataDir({ configured: join(dir, 'data'), liveDataDir: join(dir, 'live') })
  return buildApp({ accessToken: null, dataDir, widgetsDir: WIDGETS, demo: true, devicesPort: 0 })
}

/**
 * The built-in widgets' folders. Not a bare readdir: the Finder drops a `.DS_Store` into any
 * folder a person opens, and the main checkout is one.
 */
async function widgetFolders(readdir: typeof import('node:fs/promises').readdir): Promise<string[]> {
  const entries = await readdir(WIDGETS, { withFileTypes: true })
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !DEMO_LEAVES_OUT.includes(e.name)).map((e) => e.name)
}

describe('demo mode', () => {
  it('builds without constructing a single real provider', async () => {
    app = await demoApp()
    for (const [name, fn] of Object.entries(spies)) expect(fn, name).not.toHaveBeenCalled()
    expect((await app.inject({ url: '/api/demo' })).json()).toEqual({ demo: true })
    // The settings window names two made-up accounts: a demo reads no Claude Code folder.
    const accounts = await app.inject({ url: '/api/claude/accounts' })
    expect(accounts.statusCode).toBe(200)
    expect(accounts.json().accounts).toEqual([
      expect.objectContaining({ plan: 'Max', org: null }), expect.objectContaining({ plan: 'Team', org: 'Example Corp' }),
    ])
    // And the limits widget shows them as two rows, by the names the seed gave them.
    const config = (await app.inject({ url: '/api/config' })).json()
    expect(Object.values(config.privacy.claudeAccountNames)).toEqual(['Personal', 'Work'])
  })

  it('keeps Fremdev\'s report and shot off the Mac\'s clipboard', async () => {
    const { demoImageClipboard, demoPasteboard } = await import('../src/demo/clipboard.js')
    app = await demoApp()
    const opts = companionOpts.at(-1)!
    expect(opts.pasteboard).toBe(demoPasteboard)
    expect(opts.imageClipboard).toBe(demoImageClipboard)
    // They take what they are given and do nothing with it.
    await expect(demoPasteboard.write('report')).resolves.toBeUndefined()
    await expect(demoPasteboard.read()).resolves.toBe('')
    await expect(demoImageClipboard.writeJpeg(Buffer.from([0xff, 0xd8, 0xff]))).resolves.toBeUndefined()
  })

  it('shows a fixed track on companion:music and fetches no cover', async () => {
    app = await demoApp()
    const opts = companionOpts.at(-1)!
    expect(opts.demo).toBe(true)
    // A cover a browser might still name goes to the demo's network: neither `publicFetch` nor DNS.
    const artwork = opts.artwork as import('../src/companion/artwork.js').ArtworkCache
    fetched.length = 0
    lookups.length = 0
    await artwork.want('https://img.example.com/cover.jpg')
    expect(artwork.get('https://img.example.com/cover.jpg')).toBeNull()
    expect(fetched).toEqual([])
    expect(lookups).toEqual([])
  })

  it('the network doors are live: a real cover cache and a real GIF store go through them', async () => {
    const { createArtworkCache } = await import('../src/companion/artwork.js')
    const { GifStore } = await import('../src/gifs/store.js')
    lookups.length = 0
    fetched.length = 0
    // Address literals: judged without a DNS query, so this test needs no network either.
    await createArtworkCache().want('https://192.0.2.1/cover.jpg')
    await new GifStore({ dataDir: join(tmpdir(), 'fremkit-demo-unused') }).ensureCached('https://198.51.100.1/a.gif').catch(() => {})
    expect(lookups).toEqual(['192.0.2.1', '198.51.100.1'])
    // Past the lookup, the cover cache's fetch is `publicFetch`.
    fetched.length = 0
    await createArtworkCache({ isPrivate: async () => false }).want('https://img.example.com/cover.jpg')
    expect(fetched).toEqual(['https://img.example.com/cover.jpg'])
  })

  it('the spies are live: a normal build trips them', async () => {
    dir = await mkdtemp(join(tmpdir(), 'fremkit-demo-test-'))
    await expect(buildApp({ accessToken: null, dataDir: join(dir, 'data'), widgetsDir: WIDGETS, devicesPort: 0 })).rejects.toThrow(/real provider constructed/)
  })

  it('answers the weather widget through the proxy without the network', async () => {
    app = await demoApp()
    const geo = await app.inject({ url: '/api/proxy/weather?url=' + encodeURIComponent('https://geocoding-api.open-meteo.com/v1/search?name=paris&count=1') })
    expect(geo.statusCode).toBe(200)
    expect(geo.json().results[0].name).toBe('Paris')
    const forecast = await app.inject({ url: '/api/proxy/weather?url=' + encodeURIComponent('https://api.open-meteo.com/v1/forecast?latitude=1&longitude=2') })
    expect(forecast.statusCode).toBe(200)
    expect(typeof forecast.json().current.temperature_2m).toBe('number')
  })

  it('downloads a GIF through the demo fetch, without a DNS lookup', async () => {
    gifStores.length = 0
    app = await demoApp()
    expect(gifStores).toHaveLength(1)
    const gifs = gifStores[0] as import('../src/gifs/store.js').GifStore
    lookups.length = 0
    // The demo fetch answers 503 to a host it does not know: unreachable, never privateHost.
    await expect(gifs.ensureCached('https://example.com/a.gif')).rejects.toMatchObject({ code: 'unreachable' })
    expect(lookups).toEqual([])
  })

  it('keeps every other host off the wire', async () => {
    const res = await demoPublicFetch()('https://example.com/anything')
    expect(res.status).toBe(503)
  })

  it('publishes on every channel a built-in widget subscribes to, without an error', async () => {
    const config = ConfigSchema.parse(demoConfig())
    const providers = createDemoProviders({ config: () => config })
    const channels = new Set([...providers.map((p) => p.channel), ...COMPANION_SERVED])
    const { readdir } = await import('node:fs/promises')
    for (const id of await widgetFolders(readdir)) {
      const manifest = JSON.parse(await readFile(join(WIDGETS, id, 'manifest.json'), 'utf8')) as { subscriptions?: string[]; commands?: string[] }
      for (const channel of [...(manifest.subscriptions ?? []), ...(manifest.commands ?? [])]) {
        // `calendar:*` is the calendar connections', answered by the demo connection types.
        if (channel.endsWith(':*')) continue
        expect(channels, `${id} → ${channel}`).toContain(channel)
      }
    }
    for (const p of providers) {
      if (!p.poll) continue
      const data = await p.poll()
      expect(errorCode(data, false), p.channel).toBeNull()
    }
  })

  it('acts commands out on the fake state', async () => {
    const config = ConfigSchema.parse(demoConfig())
    const providers = createDemoProviders({ config: () => config })
    const spotify = providers.find((p) => p.channel === 'spotify')!
    expect(((await spotify.poll!()) as { state: string }).state).toBe('playing')
    await spotify.commands!.playPause({})
    expect(((await spotify.poll!()) as { state: string }).state).toBe('paused')
    const volume = providers.find((p) => p.channel === 'volume')!
    await volume.commands!.set({ level: 12 })
    expect(((await volume.poll!()) as { level: number }).level).toBe(12)
    const status = providers.find((p) => p.channel === 'service-status')!
    const probe = await status.commands!.probe({ instanceId: 'service-status-1' }) as { ok: boolean; results: unknown[] }
    expect(probe.ok).toBe(true)
    expect(probe.results).toHaveLength(4)
  })

  it('stops and starts its fake containers, and polls the list again at once', async () => {
    const config = ConfigSchema.parse(demoConfig())
    const refreshed: string[] = []
    const docker = createDemoProviders({ config: () => config, refresh: (channel) => { refreshed.push(channel) } })
      .find((p) => p.channel === 'docker-local')!
    type Snapshot = { data: { containers: { id: string; state: string; stats: unknown }[]; actions: string[] } }
    const states = async (): Promise<string[]> => ((await docker.poll!()) as Snapshot).data.containers.map((c) => c.state)
    const first = (await docker.poll!()) as Snapshot
    expect(first.data.actions).toEqual(['start', 'stop', 'restart'])
    expect(await states()).toEqual(['running', 'running', 'running', 'exited'])
    const [web, , , worker] = first.data.containers
    expect(await docker.commands!.stop({ id: web.id, instanceId: 'docker-1' })).toEqual({ ok: true })
    expect(await docker.commands!.start({ id: worker.id })).toEqual({ ok: true })
    expect(await states()).toEqual(['exited', 'running', 'running', 'running'])
    expect(await docker.commands!.restart({ id: web.id })).toEqual({ ok: true })
    expect(await states()).toEqual(['running', 'running', 'running', 'running'])
    expect(await docker.commands!.stop({ id: 'ffff' })).toEqual({ ok: false, error: 'unknown-container' })
    expect(refreshed).toEqual(['docker-local', 'docker-local', 'docker-local'])
  })

  it("acts out Fremdev's server list behind its switch, and its commands change nothing", async () => {
    const off = ConfigSchema.parse(demoConfig())
    const offServers = createDemoProviders({ config: () => off }).find((p) => p.channel === 'companion:servers')!
    expect(await offServers.poll!()).toEqual({ enabled: false, rows: [], canRestart: true })
    const config = ConfigSchema.parse({ ...demoConfig(), labs: { fremdev: true } })
    const servers = createDemoProviders({ config: () => config }).find((p) => p.channel === 'companion:servers')!
    type Snap = { enabled: boolean; canRestart: boolean; rows: Array<{ id: string; ports: number[]; tool: string; managed: boolean; log: string[] }> }
    const before = (await servers.poll!()) as Snap
    expect(before.enabled).toBe(true)
    expect(before.canRestart).toBe(true)
    expect(before.rows.map((r) => [r.ports[0], r.tool])).toEqual([[3000, 'Next'], [5173, 'Vite'], [6006, 'Storybook']])
    expect(before.rows.find((r) => r.managed)!.log).toHaveLength(5)
    const id = before.rows[0].id
    for (const name of ['kill', 'restart', 'open', 'reveal']) expect(await servers.commands![name]({ id })).toEqual({ ok: true })
    expect(((await servers.poll!()) as Snap).rows.map((r) => r.id)).toEqual(before.rows.map((r) => r.id))
  })

  it("acts out the Sietch widgets' channels: Codex, local models, MuteDeck", async () => {
    const config = ConfigSchema.parse(demoConfig())
    const providers = createDemoProviders({ config: () => config })
    const poll = async (channel: string): Promise<any> => providers.find((p) => p.channel === channel)!.poll!()
    const codex = await poll('codex')
    expect(codex.quotas.data.buckets[0].primary.usedPercent).toBeGreaterThan(0)
    expect(codex.history.data.threads.length).toBeGreaterThan(1)
    const live = await poll('codex-live')
    // The widget matches a live session to a stored thread by id.
    for (const s of live.sessions) expect(codex.history.data.threads.map((t: { id: string }) => t.id)).toContain(s.id)
    expect((await poll('local-models')).loaded.data.length).toBeGreaterThan(0)
    const mutedeck = providers.find((p) => p.channel === 'mutedeck')!
    expect(await poll('mutedeck')).toMatchObject({ available: true, call: 'active', mute: 'active', video: 'active' })
    await mutedeck.commands!.toggleMute({})
    expect((await poll('mutedeck')).mute).toBe('inactive')
    await mutedeck.commands!.leave({})
    expect((await poll('mutedeck')).call).toBe('inactive')
  })

  it("keeps Codex behind the same privacy switches as the real provider", async () => {
    const config = ConfigSchema.parse({ ...demoConfig(), privacy: { ...demoConfig().privacy, codexAccount: false, codexHistorySources: [] } })
    const providers = createDemoProviders({ config: () => config })
    expect(((await providers.find((p) => p.channel === 'codex')!.poll!()) as { error: string }).error).toBe('unconfigured')
    expect(((await providers.find((p) => p.channel === 'codex-live')!.poll!()) as { error: string }).error).toBe('unconfigured')
  })

  it('shows two Claude accounts with distinct names, as the limits widget draws them', async () => {
    const config = ConfigSchema.parse(demoConfig('fr'))
    const providers = createDemoProviders({ config: () => config })
    const snap = (await providers.find((p) => p.channel === 'claude-account')!.poll!()) as { source: string; accounts: { name: string; key: string; fiveHour: unknown }[] }
    expect(snap.source).toBe('account')
    expect(snap.accounts.map((a) => a.name)).toEqual(['Perso', 'Boulot'])
    expect(new Set(snap.accounts.map((a) => a.key)).size).toBe(2)
    expect(JSON.stringify(snap)).not.toMatch(/00000000-0000/)
  })

  it('publishes a Synology snapshot for the seeded NAS', async () => {
    const synology = demoConnectionTypes(defaultConnectionTypes()).find((t) => t.id === 'synology')!
    const provider = synology.createProvider!({ id: 'demo-nas', channel: 'synology:demo-nas', fields: {} } as never)
    const snap = await provider.poll!() as { error?: string; volumes: unknown[]; disks: unknown[]; cpu: number }
    expect(snap.error).toBeUndefined()
    expect(snap.volumes.length).toBeGreaterThan(0)
    expect(snap.disks.length).toBeGreaterThan(0)
    expect(ConfigSchema.parse(demoConfig()).connections.map((c) => c.type)).toContain('synology')
  })

  it('plays a Homey and a Key Light for the declared connections, and nothing else', async () => {
    const lan = demoConnectionFetch()
    const devices = await (await lan('http://192.0.2.20/api/manager/devices/device')).json() as Record<string, { capabilitiesObj: Record<string, { value: unknown }> }>
    expect(devices['demo-light-floor'].capabilitiesObj.onoff.value).toBe(false)
    await lan('http://192.0.2.20/api/manager/devices/device/demo-light-floor/capability/onoff', { method: 'PUT', body: JSON.stringify({ value: true }) })
    const after = await (await lan('http://192.0.2.20/api/manager/devices/device')).json() as typeof devices
    expect(after['demo-light-floor'].capabilitiesObj.onoff.value).toBe(true)
    expect(Object.keys(await (await lan('http://192.0.2.20/api/manager/flow/flow')).json() as object).length).toBeGreaterThan(2)
    expect((await lan('http://192.0.2.20/api/manager/flow/flow/demo-flow-movie/trigger', { method: 'POST', body: '{}' })).status).toBe(200)
    await lan('http://192.0.2.30:9123/elgato/lights', { method: 'PUT', body: JSON.stringify({ numberOfLights: 1, lights: [{ on: 0, brightness: 60, temperature: 200 }] }) })
    expect((await (await lan('http://192.0.2.30:9123/elgato/lights')).json() as { lights: unknown[] }).lights[0]).toEqual({ on: 0, brightness: 60, temperature: 200 })
    await expect(lan('https://example.com/anything')).rejects.toThrow(/no network/)
  })

  it("answers a declared connection's proxy and Test from the invented devices", async () => {
    dir = await mkdtemp(join(tmpdir(), 'fremkit-demo-test-'))
    const dev = join(dir, 'widgets-dev')
    await mkdir(join(dev, 'lamp'), { recursive: true })
    await writeFile(join(dev, 'lamp', 'index.html'), '<!doctype html><title>lamp</title>')
    await writeFile(join(dev, 'lamp', 'manifest.json'), JSON.stringify({
      id: 'lamp', name: { fr: 'Lampe', en: 'Lamp' }, version: '1.0.0', sdk: 1, minSize: [4, 4], defaultSize: [8, 4],
      connection: {
        name: { fr: 'Lampe', en: 'Lamp' }, kind: 'host', scheme: 'http',
        fields: [{ key: 'host', label: { fr: 'Adresse', en: 'Address' }, required: true }],
        test: { method: 'GET', path: '/elgato/accessory-info', expect: 200 },
        requests: [{ method: 'GET', path: '/elgato/lights' }],
      },
      settingsSchema: { connection: { type: 'connection', connectionType: 'decl:lamp:lamp', label: { fr: 'Lampe', en: 'Lamp' } } },
    }))
    const { dir: dataDir } = await prepareDemoDataDir({ configured: join(dir, 'data'), liveDataDir: join(dir, 'live') })
    app = await buildApp({ accessToken: null, dataDir, widgetsDir: WIDGETS, widgetDevDir: dev, demo: true, devicesPort: 0 })
    const put = await app.inject({ method: 'PUT', url: '/api/connections/demo-lamp', payload: { type: 'decl:lamp:lamp', name: 'Lamp', fields: { host: '192.0.2.30:9123' } } })
    expect(put.statusCode, put.body).toBeLessThan(300)
    expect((await app.inject({ method: 'POST', url: '/api/connections/demo-lamp/test' })).json()).toMatchObject({ ok: true })
    const config = (await app.inject({ url: '/api/config' })).json()
    config.widgets['lamp-1'] = { widgetId: 'lamp', showTitle: false, settings: { connection: 'demo-lamp' } }
    config.screens[0].pages.push({ id: 'lamp', name: 'Lamp', items: [{ instanceId: 'lamp-1', x: 0, y: 0, w: 8, h: 4 }] })
    expect((await app.inject({ method: 'PUT', url: '/api/config', payload: config })).statusCode).toBeLessThan(300)
    const res = await app.inject({ method: 'POST', url: '/api/proxy/lamp/conn', payload: { instanceId: 'lamp-1', method: 'GET', path: '/elgato/lights' } })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().lights[0].on).toBe(1)
  })

  it('seeds a dashboard the config schema accepts, with every built-in on it', async () => {
    const config = ConfigSchema.parse(demoConfig())
    const { readdir } = await import('node:fs/promises')
    const shown = new Set(Object.values(config.widgets).map((w) => w.widgetId))
    for (const id of await widgetFolders(readdir)) expect(shown, id).toContain(id)
    expect(config.secrets.backend).toBe('file')
  })
})

describe('the demo data folder', () => {
  it('is temporary unless named, and carries the marker', async () => {
    const prepared = await prepareDemoDataDir({ liveDataDir: '/nonexistent' })
    try {
      expect(prepared.temporary).toBe(true)
      expect(existsSync(join(prepared.dir, DEMO_MARKER))).toBe(true)
      expect(existsSync(join(prepared.dir, 'fremkit.json'))).toBe(true)
      // The calendars' required address, so the editor does not list them as broken.
      const stored = Object.keys(JSON.parse(await readFile(join(prepared.dir, 'secrets.json'), 'utf8')))
      expect(stored).toContain('demo-work/url')
      expect(stored).toContain('demo-nas/password')
    } finally {
      await rm(prepared.dir, { recursive: true, force: true })
    }
  })

  it('refuses the live folder, and a folder holding a real dashboard', async () => {
    dir = await mkdtemp(join(tmpdir(), 'fremkit-demo-test-'))
    await expect(prepareDemoDataDir({ configured: join(dir, 'live'), liveDataDir: join(dir, 'live') })).rejects.toBeInstanceOf(DemoDataDirError)
    await mkdir(join(dir, 'real'))
    await writeFile(join(dir, 'real', 'fremkit.json'), '{}')
    await expect(prepareDemoDataDir({ configured: join(dir, 'real'), liveDataDir: join(dir, 'live') })).rejects.toBeInstanceOf(DemoDataDirError)
    expect(await readFile(join(dir, 'real', 'fremkit.json'), 'utf8')).toBe('{}')
  })

  it('reuses a demo folder as it was left', async () => {
    dir = await mkdtemp(join(tmpdir(), 'fremkit-demo-test-'))
    const first = await prepareDemoDataDir({ configured: join(dir, 'd'), liveDataDir: join(dir, 'live') })
    await writeFile(join(first.dir, 'fremkit.json'), '{"edited":true}')
    await prepareDemoDataDir({ configured: join(dir, 'd'), liveDataDir: join(dir, 'live') })
    expect(await readFile(join(first.dir, 'fremkit.json'), 'utf8')).toBe('{"edited":true}')
  })
})
