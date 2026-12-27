import { afterEach, describe, expect, it } from 'vitest'
import { effectScope, nextTick, watchEffect } from 'vue'
import { z } from 'zod'
import { useForm } from '../src'
import { flush } from './utils/dom'

const scope = effectScope()
afterEach(() => scope.stop())

describe('what a field follows', () => {
  it('is its own error, validity and checks, not those of the others', async () => {
    const names = ['a', 'b', 'c'] as const
    const schema = z.object({ a: z.string().min(2), b: z.string().min(2), c: z.string().min(2) })
    const runs: Record<string, number> = { a: 0, b: 0, c: 0 }
    const seen: Record<string, unknown> = {}
    const form = scope.run(() => {
      const made = useForm({
        schema,
        defaultValues: { a: 'ok', b: 'ok', c: 'ok' },
        showErrors: 'input',
      })
      for (const name of names) {
        const field = made.field(name)
        watchEffect(() => {
          runs[name]!++
          seen[name] = [field.attrs, field.error, field.errors, field.valid, field.pending]
        })
      }
      return made
    })!
    // Its limits are there from the first run, so an input doesn't render again for them.
    expect((seen.a as [{ minlength?: number }])[0].minlength).toBe(2)
    await flush()
    expect(runs).toEqual({ a: 1, b: 1, c: 1 })
    Object.assign(runs, { a: 0, b: 0, c: 0 })

    form.setValue('a', 'x')
    await nextTick()
    expect(form.field('a').error).toBeTruthy()
    expect(runs).toEqual({ a: 1, b: 0, c: 0 })

    form.setErrors({ b: 'Taken' })
    await nextTick()
    expect(form.field('b').error).toBe('Taken')
    expect(runs).toEqual({ a: 1, b: 1, c: 0 })
  })

  const people = z.object({ people: z.array(z.object({ name: z.string().min(1) })) })
  const made = (count: number) =>
    effectScope(true).run(() =>
      useForm({
        schema: people,
        defaultValues: { people: Array.from({ length: count }, (_, i) => ({ name: `n${i}` })) },
      }),
    )!

  it('is not what a row added or edited elsewhere in its list does', async () => {
    const list = made(3).field('people')
    const [first, second, third] = list.items
    list.push({ name: 'new' })
    expect(list.items).toHaveLength(4)
    expect(list.items.slice(0, 3)).toEqual([first, second, third])
    expect(list.items[0]).toBe(first)

    const before = list.items
    second!.field.name.value = 'edited'
    expect(list.items).toBe(before)
    list.remove(1)
    expect(list.items[0]).toBe(first)
    expect(list.items[1]).not.toBe(second)
    expect(list.items.map((item) => item.field.name.value)).toEqual(['n0', 'n2', 'new'])
  })

  it('includes what is dirty when rows move, though its value is the same', async () => {
    const form = effectScope(true).run(() =>
      useForm({ schema: people, defaultValues: { people: [{ name: 'a' }, { name: 'b' }] } }),
    )!
    const list = form.field('people')
    const first = form.field('people.0.name')
    list.items[1]!.field.name.value = 'a'
    expect(first.dirty).toBe(false)
    list.swap(0, 1)
    expect(first.value).toBe('a')
    expect(first.dirty).toBe(true)
  })

  it('costs a keystroke next to nothing, however long the list', async () => {
    const time = async (read: boolean) => {
      const form = made(4000)
      const run = effectScope(true)
      if (read)
        run.run(() => {
          for (const { field } of form.field('people').items)
            watchEffect(() => void [field.name.value, field.name.error, field.name.dirty])
        })
      await form.validate()
      const taken: number[] = []
      for (let i = 0; i < 40; i++) {
        const start = performance.now()
        for (let j = 0; j < 10; j++) {
          form.setValue('people.0.name', `v${i}${j}`)
          await nextTick()
        }
        taken.push(performance.now() - start)
      }
      run.stop()
      return taken.sort((a, b) => a - b)[20]!
    }
    await time(true) // warm up
    // Every field once followed the form's values: 4000 of them woke for each letter, 14 times the cost.
    expect(await time(true)).toBeLessThan((await time(false)) * 4)
  })
})
