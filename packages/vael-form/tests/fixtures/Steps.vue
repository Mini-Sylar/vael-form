<template>
  <form novalidate data-test="form">
    <input v-model="account.email" data-test="email" v-bind="attrs.account.email" />
    <!-- the step on the page, after one that already shows an error -->
    <input v-model="profile.name" data-test="name" v-bind="attrs.profile.name" />
    <button type="button" data-test="back">back</button>
    <button type="button" data-test="next" @click="next">next</button>
  </form>
</template>

<script setup lang="ts">
import { z } from 'zod'
import { useForm } from '../../src'

const { model, attrs, validate } = useForm({
  schema: z.object({
    account: z.object({ email: z.email() }),
    profile: z.object({ name: z.string().min(2) }),
  }),
  defaultValues: { account: { email: '' }, profile: { name: '' } },
})
const { account, profile } = model

async function next() {
  await validate('account')
  await validate('profile', { focus: true })
}
</script>
