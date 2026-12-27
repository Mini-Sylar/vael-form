---
'vael-form': patch
---

## Focus on the field to fix

- **Server errors:** when `onSubmit` puts errors on fields with `setErrors`, focus now goes to the first of them once `onSubmit` is done, also when it throws afterwards. Before, only an invalid submit moved focus, so a keyboard or screen reader user stayed on the button. If the user has moved to another field meanwhile, focus stays there.
- **Steps:** `validate('account', { focus: true })` focuses the first invalid field of that step, as a submit does for the whole form. `field('email').validate({ focus: true })` works the same. Without the option, `validate` leaves focus alone, as before.
