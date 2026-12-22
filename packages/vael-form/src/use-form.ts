import type { StandardSchemaV1 } from '@standard-schema/spec'
import * as vue from 'vue'
import {
  getCurrentInstance,
  hasInjectionContext,
  inject,
  markRaw,
  provide,
  toValue,
  useId,
} from 'vue'
import { computed } from 'vue'
import { CONFIG_KEY, FORM_KEY } from './constants'
import { FormCore } from './core'
import { createModel } from './model'
import { createTree } from './trees'
import type { PlainFormOptions, Form, UseFormOptions } from './types'

/**
 * Whether a component is being set up. `getCurrentInstance()` is null in a Vapor component, and
 * `hasInjectionContext()` is also true under `app.runWithContext` (a Pinia store): Vue 3.6's
 * `useInstanceInfo()` sees vdom and Vapor components alike; on 3.5, `getCurrentInstance()` is exact.
 */
function inComponent(): boolean {
  const info = (vue as { useInstanceInfo?: () => unknown }).useInstanceInfo
  return info ? info() !== null : getCurrentInstance() !== null
}

/**
 * `validate` rules as a schema. The code that runs them is a chunk of its own, loaded as the form is
 * made, so a form with a schema library never pays for it; a validation that has to wait for it is
 * simply an async one.
 */
function validatorSchema(rules: unknown): StandardSchemaV1 {
  let loaded: StandardSchemaV1 | undefined
  const loading = import('./validator').then(
    (module) => (loaded = module.validator(rules as never)),
  )
  return {
    '~standard': {
      version: 1,
      vendor: 'vael-form',
      validate: (value) =>
        loaded
          ? loaded['~standard'].validate(value)
          : loading.then((schema) => schema['~standard'].validate(value)),
    },
  }
}

const CORE = Symbol('core')

/**
 * The properties every form shares, each made when a form's is first read: `views` as they are,
 * `state` as a computed.
 */
const lazily = (
  views: Record<string, (core: FormCore) => object>,
  state: Record<string, (core: FormCore) => unknown>,
): PropertyDescriptorMap => {
  const out: PropertyDescriptorMap = {}
  for (const key in { ...views, ...state })
    out[key] = {
      enumerable: true,
      get(this: { [CORE]: FormCore }) {
        const core = this[CORE]
        return (core.views[key] ??= views[key]?.(core) ?? computed(() => state[key]!(core)))
      },
    }
  return out
}

const VIEWS = /* @__PURE__ */ lazily(
  {
    model: createModel,
    errors: (core) => createTree(core, 'error'),
    attrs: (core) => createTree(core, 'attrs'),
  },
  {
    values: (core) => core.values.value,
    errorList: (core) => core.errors(true),
    allErrors: (core) => core.errors(false),
    valid: (core) => core.valid,
    dirty: (core) => core.dirty,
    touched: (core) => core.touchedSet.value.size > 0,
    pending: (core) => core.pending,
    submitting: (core) => core.submittingRef.value,
    submitCount: (core) => core.submitCountRef.value,
  },
)

/** A form validated by plain `validate` rules, typed from `defaultValues` or from `useForm<Values>`... */
export function useForm<T extends object = Record<string, unknown>>(
  options: PlainFormOptions<T>,
): Form<StandardSchemaV1<T, T>>
/** ...or by a schema library (or any Standard Schema). */
export function useForm<S extends StandardSchemaV1>(options: UseFormOptions<S>): Form<S>
export function useForm(
  given: UseFormOptions<StandardSchemaV1> | PlainFormOptions<object>,
): Form<StandardSchemaV1> {
  const options = (
    'schema' in given ? given : { ...given, schema: validatorSchema(given.validate) }
  ) as UseFormOptions<StandardSchemaV1>
  const component = inComponent()
  // An app's config reaches a form made in a store too: Pinia sets stores up inside the app.
  const config = hasInjectionContext() ? inject(CONFIG_KEY, undefined) : undefined
  const core = new FormCore(
    options as unknown as UseFormOptions<StandardSchemaV1>,
    () => toValue(config),
    options.id ?? (component ? useId() : undefined),
  )

  const form = {
    field: (path: string) => core.field(path),
    watch: (path: string, handler: never, options?: never) =>
      core.watchField(path, handler, options),
    setValue: core.setValue,
    setValues: core.setValues,
    validate: core.validate,
    handleSubmit: core.handleSubmit,
    reset: core.reset,
    setErrors: core.setErrors,
    clearErrors: core.clearErrors,
  } as unknown as Form<StandardSchemaV1>
  // Shared by every form, and each made on first use: one that isn't read costs nothing.
  Object.defineProperty(form, CORE, { value: core })
  Object.defineProperties(form, VIEWS)
  core.owner = form

  if (component) provide(FORM_KEY, form as never)
  return markRaw(form)
}
