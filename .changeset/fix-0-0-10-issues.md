---
'vael-form': patch
---

## Focus on the field to fix

- **Server errors:** when `onSubmit` puts errors on fields with `setErrors`, focus now goes to the first of them once `onSubmit` is done, also when it throws afterwards. Before, only an invalid submit moved focus, so a keyboard or screen reader user stayed on the button. If the user has moved to another field meanwhile, focus stays there.
- **Steps:** `validate('account', { focus: true })` focuses the first invalid field of that step, as a submit does for the whole form. `field('email').validate({ focus: true })` works the same. Without the option, `validate` leaves focus alone, as before.

## Forms render once

- **Fewer renders:** the code behind the schema's limits (`minlength`, `max`, `aria-required`) was a chunk that every form with a schema library asked for as it rendered, so each input rendered a second time when it arrived, on every mount. It is now part of the core: inputs render once, and there is one request less. The limits are also worked out once per schema, not once per row of a list, so a form of 900 fields is ready in about half the time. A form with a schema library downloads about 0.4 KB less in all; the core on its own is about 11 KB gzipped.
- **Server rendering:** the server's HTML now has the limits too. Before, they appeared after the page became interactive.
