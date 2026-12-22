import { afterEach, describe, expect, it, vi } from 'vitest'
import { cdp, server, userEvent } from 'vitest/browser'
import { $, flush, text, type } from './utils/dom'
import { mount } from './utils/mount'
import type { Mounted } from './utils/mount'
import { zodSignup } from './schemas'
import Kitchen from './fixtures/Kitchen.vue'
import Signup from './fixtures/Signup.vue'

let mounted: Mounted | undefined
afterEach(() => mounted?.unmount())

const input = (name: string) => $<HTMLInputElement>(mounted!.host, name)!
const shown = (name: string) => text(mounted!.host, name)
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 20))
  await flush()
}

/** The browser's own `focusout`, which a test can't send: `isTrusted` is the browser's to set. */
const trusted = (field: HTMLElement) =>
  new Proxy(new FocusEvent('focusout', { bubbles: true }), {
    get: (event, key) =>
      key === 'isTrusted'
        ? true
        : key === 'target' || key === 'currentTarget'
          ? field
          : Reflect.get(event, key, event),
  })

describe('the window losing focus while a field has it', () => {
  it('is not leaving the field: switching tab, or the popup Safari fills a form from', async () => {
    let form: { attrs: { email: { onFocusout: (event: FocusEvent) => void } } } | undefined
    mounted = mount(Signup, { schema: zodSignup, ready: (f: never) => (form = f) })
    await flush()
    await userEvent.type(input('email'), 'n')
    expect(document.activeElement).toBe(input('email'))

    form!.attrs.email.onFocusout(trusted(input('email')))
    await settle()
    expect(shown('email-error')).toBeUndefined()

    // Focus really moving on still counts.
    await userEvent.click(input('password'))
    await settle()
    expect(shown('email-error')).toBe('Invalid email')
  })
})

describe('a press whose release the page never hears', () => {
  it('does not hold back the error of a field left with the keyboard after it', async () => {
    mounted = mount(Signup, { schema: zodSignup })
    await flush()
    // A native select or a context menu takes the release for itself.
    document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    await userEvent.type(input('email'), 'nope')
    await userEvent.tab()
    await settle()
    expect(shown('email-error')).toBe('Invalid email')
  })
})

describe('a checkbox clicked in a browser that gives it no focus', () => {
  // What Safari does, in any engine: the click lands, the focus doesn't.
  const press = async (field: HTMLElement) => {
    const at = { bubbles: true, composed: true, cancelable: true }
    field.dispatchEvent(new PointerEvent('pointerdown', at))
    field.dispatchEvent(new MouseEvent('mousedown', at))
    field.dispatchEvent(new PointerEvent('pointerup', at))
    field.dispatchEvent(new MouseEvent('mouseup', at))
    field.click()
    await settle()
  }

  it('is left at the next press elsewhere, not at one on its own group', async () => {
    mounted = mount(Kitchen, { showErrors: 'edited' })
    await flush()
    await press(input('topic-vue'))
    await press(input('topic-vue'))
    await press(input('topic-ts'))
    await press(input('topic-ts'))
    expect(document.activeElement).toBe(document.body)
    expect(shown('topics-error')).toBeUndefined()

    await press(mounted.host)
    expect(shown('topics-error')).toBeTruthy()
  })

  it('is left when the keyboard moves to another field', async () => {
    mounted = mount(Kitchen, { showErrors: 'edited' })
    await flush()
    await press(input('topic-vue'))
    await press(input('topic-vue'))
    input('name').focus()
    await settle()
    expect(shown('topics-error')).toBeTruthy()
  })
})

// Real clicks and keys: in Safari's engine the clicked box takes no focus.
describe('a group of checkboxes, by hand', () => {
  it('is not left by Tab from a clicked box to its neighbour', async () => {
    mounted = mount(Kitchen, { showErrors: 'edited' })
    await flush()
    await userEvent.click(input('topic-vue'))
    await userEvent.click(input('topic-vue'))
    // Where Tab goes from the box, in a browser that gave it no focus.
    input('topic-ts').focus()
    await settle()
    expect(shown('topics-error')).toBeUndefined()

    input('name').focus()
    await settle()
    expect(shown('topics-error')).toBeTruthy()
  })
})

it('a click on a button that takes no focus lands, and the field it left shows its error', async () => {
  const handleInvalid = vi.fn()
  mounted = mount(Signup, { schema: zodSignup, handleInvalid })
  await flush()
  await userEvent.type(input('email'), 'nope')
  await userEvent.click($(mounted.host, 'submit')!)
  await settle()
  expect(handleInvalid).toHaveBeenCalledTimes(1)
  expect(shown('email-error')).toBe('Invalid email')
  expect(document.activeElement).toBe(mounted.host.querySelector('[aria-invalid="true"]'))
})

describe('a tap on a phone', () => {
  it('shows the error of the field it left only once its click has landed', async () => {
    const handleInvalid = vi.fn()
    mounted = mount(Signup, { schema: zodSignup, handleInvalid })
    await flush()
    input('email').focus()
    await type(input('email'), 'nope')
    const submit = $<HTMLButtonElement>(mounted.host, 'submit')!
    const at = { bubbles: true, composed: true, cancelable: true }
    // A phone's order: the finger is up before the mouse events made from it, which move focus.
    submit.dispatchEvent(new PointerEvent('pointerdown', at))
    submit.dispatchEvent(new PointerEvent('pointerup', at))
    await settle()
    submit.dispatchEvent(new MouseEvent('mousedown', at))
    submit.focus()
    await flush()
    expect(shown('email-error')).toBeUndefined()

    submit.dispatchEvent(new MouseEvent('mouseup', at))
    submit.click()
    await settle()
    expect(handleInvalid).toHaveBeenCalledTimes(1)
    expect(shown('email-error')).toBe('Invalid email')
  })
})

describe.runIf(server.browser === 'chromium')('a real tap', () => {
  it('still submits when leaving the field moves the button', async ({ skip }) => {
    const handleInvalid = vi.fn()
    mounted = mount(Signup, { schema: zodSignup, handleInvalid })
    await flush()
    input('email').focus()
    await type(input('email'), 'nope')
    const log: string[] = []
    for (const name of ['pointerdown', 'pointerup', 'mousedown', 'focusout', 'mouseup', 'click'])
      document.addEventListener(
        name,
        (e) => log.push(`${name}:${(e.target as HTMLElement).dataset?.test}`),
        { capture: true, once: true },
      )
    const box = $(mounted.host, 'submit')!.getBoundingClientRect()
    const frame = window.frameElement!.getBoundingClientRect()
    const scale = frame.width / window.innerWidth
    const x = frame.x + (box.x + box.width / 2) * scale
    const y = frame.y + (box.y + box.height / 2) * scale
    // Playwright's session has `send`; vitest's type for it is empty.
    const session = cdp() as unknown as { send: (name: string, options: object) => Promise<void> }
    await session.send('Input.synthesizeTapGesture', { x, y, gestureSourceType: 'touch' })
    // Some headless builds make no mouse events from it: focus never moves, so nothing is tested.
    const pressed = () => expect(log.join(' ')).toContain('mousedown')
    await vi.waitFor(pressed).catch(() => skip('the browser made no click from the tap'))
    await settle()
    expect(handleInvalid, log.join(' ')).toHaveBeenCalledTimes(1)
  })
})
