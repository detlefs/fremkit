import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { WIDGET_SWIPE_EVENT } from '../src/shared/widgetMessages'

/**
 * The helper's dashboard window turns a two-finger trackpad swipe into the event the dashboard
 * already turns its pages on. The name lives in two languages that cannot import each other, so
 * the two copies are compared rather than trusted: renaming one without the other would leave the
 * window's swipe doing nothing, with every other test green.
 */
describe('the swipe the helper sends from its dashboard window', () => {
  it('is the event the dashboard listens to', async () => {
    const swift = await readFile(
      fileURLToPath(new URL('../../native/Sources/FremkitCore/TrackpadSwipe.swift', import.meta.url)),
      'utf8',
    )
    const name = /static let pageEvent = "([^"]+)"/.exec(swift)
    expect(name, 'pageEvent not found in TrackpadSwipe.swift').not.toBeNull()
    expect(name![1]).toBe(WIDGET_SWIPE_EVENT)
  })
})
