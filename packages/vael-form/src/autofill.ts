// @env browser
/**
 * Whether `target` still holds a value its browser filled in. Chrome reveals autofill as a whole
 * interaction (focus, input, change, blur, all in a few milliseconds), so the blur it sends is not
 * the user leaving the field. The state ends as soon as the user types in it.
 */
export function isAutofilled(target: EventTarget | null | undefined): boolean {
  try {
    // `:is` skips the spelling a browser doesn't know.
    return (target as Element).matches(':is(:autofill, :-webkit-autofill)')
  } catch {
    // No target, not an element, or a test's DOM that knows neither.
    return false
  }
}
