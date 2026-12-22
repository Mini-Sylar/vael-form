import type { StandardSchemaV1 } from '@standard-schema/spec'
import { inject, toValue } from 'vue'
import type { MaybeRefOrGetter } from 'vue'
import { FORM_KEY } from './constants'
import { named } from './path'
import type { FieldFor, Form } from './types'

/**
 * The nearest `useForm` above this component, typed by the schema you name:
 * `useFormContext<typeof schema>().field('email')` completes its paths.
 */
export function useFormContext<S extends StandardSchemaV1 = StandardSchemaV1>(): Form<S> {
  const form = inject(FORM_KEY, undefined)
  if (!form) throw new Error('[vael-form] useFormContext() needs a useForm() in a parent component')
  return form as unknown as Form<S>
}

/**
 * A field of the nearest form by path, for a reusable input component. The path can be a ref or a
 * getter (`() => props.name`), and the field follows it.
 */
export function useField<T = unknown>(path: MaybeRefOrGetter<string>): FieldFor<T> {
  const form = useFormContext()
  const current = (): object => (form.field as (path: string) => object)(toValue(path))
  return new Proxy({} as object, {
    get: named((key) => Reflect.get(current(), key)),
    set: (_, key, value) => Reflect.set(current(), key, value),
  }) as FieldFor<T>
}
