import { expect, it } from 'vitest'
import { isAutofilled } from '../src/autofill'

it('looks for an autofilled input with a selector this browser takes', () => {
  const field = document.createElement('input')
  expect(field.matches(':is(:autofill, :-webkit-autofill)')).toBe(false)
  expect(field.matches(':is(:autofill, :-webkit-autofill, input)')).toBe(true)
  expect(isAutofilled(field)).toBe(false)
  expect(isAutofilled(null)).toBe(false)
  expect(isAutofilled(window)).toBe(false)
})
