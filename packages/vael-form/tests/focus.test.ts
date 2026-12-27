import { afterEach, describe, expect, it } from 'vitest'
import { $, flush } from './utils/dom'
import { mount } from './utils/mount'
import type { Mounted } from './utils/mount'
import Choices from './fixtures/Choices.vue'
import Options from './fixtures/Options.vue'
import Signup from './fixtures/Signup.vue'
import Steps from './fixtures/Steps.vue'
import { zodSignup } from './schemas'

let mounted: Mounted | undefined
afterEach(() => mounted?.unmount())

const at = (name: string) => $(mounted!.host, name)

async function submit() {
  at('submit')!.click()
  await flush()
  await flush()
}

describe('a failed submit whose first invalid field is a group', () => {
  it('focuses the first enabled radio of a fieldset when none is checked', async () => {
    mounted = mount(Choices)
    await submit()
    expect(document.activeElement).toBe(at('plan-pro'))
  })

  it('focuses the first checkbox of a checkbox group', async () => {
    mounted = mount(Choices, { defaultValues: { plan: 'pro', size: 'm' } })
    await submit()
    expect(document.activeElement).toBe(at('topic-vue'))
  })

  it('focuses the checked radio of a radiogroup div', async () => {
    mounted = mount(Choices, { defaultValues: { plan: 'pro', topics: ['vue'], size: 'm' } })
    await submit()
    expect(at('size')!.getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(at('size-m'))
  })

  it('does the same when submitted from code', async () => {
    let form: { handleSubmit: () => Promise<boolean> } | undefined
    mounted = mount(Choices, { ready: (made: never) => (form = made) })
    expect(await form!.handleSubmit()).toBe(false)
    await flush()
    expect(document.activeElement).toBe(at('plan-pro'))
  })
})

describe("a failed submit whose first invalid field is a list's own error", () => {
  it('focuses the empty list, described by its error', async () => {
    mounted = mount(Options)
    await submit()
    const list = at('options')!
    expect(document.activeElement).toBe(list)
    expect(list.getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById(list.getAttribute('aria-describedby')!)!.textContent).toBe(
      'Add an option',
    )
  })

  it('does the same when submitted from code', async () => {
    let form: { handleSubmit: () => Promise<boolean> } | undefined
    mounted = mount(Options, { ready: (made: never) => (form = made) })
    expect(await form!.handleSubmit()).toBe(false)
    await flush()
    expect(document.activeElement).toBe(at('options'))
  })

  it('leaves the list out of the tab order once focus moves on', async () => {
    mounted = mount(Options)
    await submit()
    at('add')!.click()
    await flush()
    expect(document.activeElement).toBe(at('option-0'))
    expect(at('options')!.hasAttribute('tabindex')).toBe(false)
  })
})

describe('a failed step', () => {
  it('focuses the first invalid field of that step, not an earlier one', async () => {
    mounted = mount(Steps)
    at('back')!.focus()
    at('next')!.click()
    await flush()
    await flush()
    expect(at('email')!.getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(at('name'))
  })

  it('works from one field too', async () => {
    let form: { field: (path: string) => { validate: (o?: object) => Promise<boolean> } }
    mounted = mount(Signup, { schema: zodSignup, ready: (made: never) => (form = made) })
    expect(await form!.field('password').validate({ focus: true })).toBe(false)
    expect(document.activeElement).toBe(at('password'))
  })

  it('leaves focus alone without the option, or when the step is valid', async () => {
    let form: { validate: (path?: string, o?: object) => Promise<boolean> }
    mounted = mount(Signup, {
      schema: zodSignup,
      defaultValues: { email: 'me@example.com', password: 'x' },
      ready: (made: never) => (form = made),
    })
    at('submit')!.focus()
    expect(await form!.validate()).toBe(false)
    expect(await form!.validate('email', { focus: true })).toBe(true)
    await flush()
    expect(document.activeElement).toBe(at('submit'))
  })
})

describe("a server's errors set in onSubmit", () => {
  type Made = { setErrors: (errors: object) => void }

  /** A valid form whose server answers when `answer` is called. */
  function sent(then?: () => void) {
    let form: Made
    let answer!: () => void
    mounted = mount(Signup, {
      schema: zodSignup,
      defaultValues: { email: 'me@example.com', password: 'long enough' },
      ready: (made: never) => (form = made),
      handle: async () => {
        await new Promise<void>((resolve) => (answer = resolve))
        form.setErrors({ password: 'Seen in a leak', email: 'Already taken' })
        then?.()
      },
    })
    return () => answer()
  }

  async function press() {
    at('submit')!.focus()
    at('submit')!.click()
    await flush()
    await flush()
  }

  it('focuses the first field they are on', async () => {
    const answer = sent()
    await press()
    answer()
    await flush()
    await flush()
    expect(at('email-error')!.textContent!.trim()).toBe('Already taken')
    expect(document.activeElement).toBe(at('email'))
  })

  it('does so when the button was disabled meanwhile and lost focus', async () => {
    const answer = sent()
    await press()
    at('submit')!.blur()
    answer()
    await flush()
    await flush()
    expect(document.activeElement).toBe(at('email'))
  })

  it('does so when the handler throws after setting them', async () => {
    const answer = sent(() => {
      throw new Error('refused')
    })
    const caught = new Promise<PromiseRejectionEvent>((resolve) =>
      window.addEventListener(
        'unhandledrejection',
        (event) => {
          event.preventDefault()
          event.stopImmediatePropagation()
          resolve(event)
        },
        { once: true, capture: true },
      ),
    )
    await press()
    answer()
    await caught
    expect(document.activeElement).toBe(at('email'))
  })

  it("doesn't pull the user back from a field they moved to", async () => {
    const answer = sent()
    await press()
    at('password')!.focus()
    answer()
    await flush()
    await flush()
    expect(document.activeElement).toBe(at('password'))
  })
})
