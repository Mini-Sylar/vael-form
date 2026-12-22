import type { InjectionKey, MaybeRefOrGetter } from 'vue'
import type { FormConfig, FormContext } from './types'

// `Symbol.for`, so two copies of the package (or another package providing the config) still meet.
export const CONFIG_KEY: InjectionKey<MaybeRefOrGetter<FormConfig>> = Symbol.for('vael-form:config')
export const FORM_KEY: InjectionKey<FormContext> = Symbol.for('vael-form:form')

/** Where the form's messages sit in the app's catalog unless it says otherwise: `formKit.tooSmall.string`. */
export const DEFAULT_PREFIX = 'formKit'

/** Marks a schema message as an i18n key (see `msg`). */
export const MESSAGE_TAG = '$t:'

/** What JavaScript asks any object for: never a field of the form. */
export const NOT_A_KEY: ReadonlySet<string> = new Set([
  'toString',
  'valueOf',
  'toJSON',
  'constructor',
])
