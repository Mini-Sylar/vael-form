import { createSSRApp, defineComponent, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { useForm } from './use-form'

const schema = z.object({ email: z.email('Invalid email') })

describe('server rendering', () => {
  it('renders ids, names and the initial value, and shows no error', async () => {
    const App = defineComponent({
      setup() {
        const form = useForm({ schema, defaultValues: { email: 'nope' } })
        const email = form.field('email')
        return () =>
          h('div', [
            h('input', { ...email.attrs, value: email.value }),
            email.error ? h('p', email.error) : null,
            h('output', String(form.valid.value)),
          ])
      },
    })
    const html = await renderToString(createSSRApp(App))
    expect(html).toMatch(/<input[^>]*name="email"/)
    expect(html).toMatch(/id="[^"]+-email"/)
    expect(html).toContain('value="nope"')
    expect(html).not.toContain('Invalid email')
    expect(html).not.toContain('aria-invalid')
  })

  it("has the schema's limits, a union's from its active branch", async () => {
    const pay = z.discriminatedUnion('type', [
      z.object({ type: z.literal('card'), number: z.string().min(12).max(19) }),
      z.object({ type: z.literal('iban'), number: z.string().max(34) }),
    ])
    const App = defineComponent({
      setup() {
        const form = useForm({ schema: pay, defaultValues: { type: 'card' } })
        // Read in setup, where a watcher made on the server goes to Vue's own list.
        const { attrs } = form.field('number')
        return () => h('input', { ...attrs })
      },
    })
    const warn = vi.spyOn(console, 'warn')
    expect(await renderToString(createSSRApp(App))).toMatch(
      /aria-required="true" minlength="12" maxlength="19"/,
    )
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('gives the same ids on every render', async () => {
    const App = defineComponent({
      setup() {
        const email = useForm({ schema }).field('email')
        return () => h('input', email.attrs)
      },
    })
    expect(await renderToString(createSSRApp(App))).toBe(await renderToString(createSSRApp(App)))
  })
})
