# better-contact

Application-defined feedback, abuse reports, ratings, and inquiries for [Better Auth](https://www.better-auth.com/). Define your own fields, states, and access rules—each model maps to native database columns.

## Install

```sh
npm install better-contact
```

## Quick Start

### 1. Add the server plugin

```ts
import { betterAuth } from 'better-auth'
import { contact } from 'better-contact'
import { z } from 'zod'

export const auth = betterAuth({
  plugins: [
    contact({
      models: {
        feedback: {
          idempotency: false, // Opt out for simple anonymous forms (see Idempotency)
          fields: {
            message: {
              type: 'string',
              validate: z.string().trim().min(1).max(2000), // Or validator: { input, output }
            },
            clientIp: {
              type: 'string',
              input: false, // Server-managed field resolved after validation and access checks
              resolve: ({ headers }) => headers?.get('x-forwarded-for') ?? 'unknown',
            },
            priority: {
              type: 'number',
              input: false,
              defaultValue: 0,
            },
          },
          states: {
            received: { default: true },
            reviewed: {},
          },
          access: {
            create: () => true,
          },
          hooks: {
            create: {
              after: async ({ record }): Promise<void> => {
                // Send staff notifications here
              },
            },
          },
        },
      },
    }),
  ],
})
```

Generate and apply the database migration:

```sh
npx auth@latest generate
```

This creates a `contact_feedback` table with your fields plus `id`, `userId`, `state`, `revision`, `createdAt`, and `updatedAt`. Standard Schema validators (Zod, Valibot, etc.) are supported.

### 2. Call from the client

```ts
import { createAuthClient } from 'better-auth/client'
import { contactClient } from 'better-contact/client'
import type { auth } from './auth'

const client = createAuthClient({
  plugins: [contactClient<typeof auth>()],
})

const { data, error } = await client.contact.feedback.create({
  data: { message: 'Please add keyboard shortcuts' },
})
```

On the server, call `auth.api.feedbackCreateContact({ body: { data }, headers })` or the generic `auth.api.createContact({ body: { model: 'feedback', data }, headers })`. Both enforce the same validation and access policies as HTTP.

> **Proxy / CORS note:** Preserve the `x-better-contact-date-paths` response header through proxies and CORS so `contactClient` can restore `Date` values.

## Access Control & Listing

**Everything is denied by default**, including reading your own submission. Configure `access` callbacks (`create`, `read`, `update`, `transition`, `delete`, `list`) per model. Policies fail closed: returning `false` (or throwing a non-`APIError`) denies the operation (`403 CONTACT_ACCESS_DENIED` on `create`/`list` and idempotency replay; `404 CONTACT_NOT_FOUND` on record-scoped `read`/`update`/`transition`/`delete`), while throwing an explicit `APIError` preserves that error as-is.

`access.list` returns `false` or a database filter scope (`{ where: [...] }`):

```ts
access: {
  list: ({ session }) =>
    session ? { where: [{ field: 'userId', value: session.user.id }] } : false,
},
list: {
  filters: ['state', 'userId'],
  orderBy: ['createdAt', 'priority'],
  search: ['message'],
  count: true,
},
```

Client queries are always ANDed with the policy scope, returning `{ model, records, hasMore, nextCursor, count? }` with URL-safe Base64url cursors:

```ts
const { data } = await client.contact.feedback.list({
  filters: [{ field: 'state', value: 'received' }],
  orderBy: { field: 'createdAt', direction: 'desc' },
  search: { field: 'message', term: 'keyboard' },
  count: true,
  limit: 20,
})
if (data?.hasMore && data.nextCursor) {
  // Fetch the next page with cursor: data.nextCursor
}
```

## Operations & Lifecycle

| Client (`client.contact.*`) | Server (`auth.api.*`) | Input |
| --- | --- | --- |
| `create` | `createContact` | `{ model, data, idempotencyKey? }` |
| `read` | `readContact` | `{ model, id }` |
| `list` | `listContacts` | `{ model, limit?, cursor?, filters?, orderBy?, search?, count? }` |
| `update` | `updateContact` | `{ model, id, revision, data }` |
| `transition` | `transitionContact` | `{ model, id, revision, state }` |
| `delete` | `deleteContact` | `{ model, id, revision }` |
| `bulk` | `bulkContacts` | `{ items: [{ operation, model, id, revision, ... }] }` |

Every operation also has a model-bound shortcut (e.g. `client.contact.feedback.transition`, `auth.api.feedbackTransitionContact`) that omits `model`.

- **Field & model validation:** Each `ContactField` accepts either the `validate` Standard Schema shorthand or `validator: { input, output }` (mutually exclusive). Fields with `input: false` may define `resolve: ({ headers, session, ... }) => ...` (evaluated on `create` after `prepare`, `access`, `guard`, and replay checks in declaration order; skipped on idempotency replay and excluded from the submission fingerprint). Models also accept a cross-field `validate?: StandardSchemaV1` schema checked after field resolution/size checks on `create` and against `{ ...record, ...changes }` on non-empty `update`s (`400 CONTACT_VALIDATION`).
- **JSON normalization:** In `type: 'json'` fields without a custom `transform.input`, own enumerable plain-object properties with `undefined` values are recursively omitted before storage and idempotency fingerprinting, while `undefined` array elements (`[undefined]`), non-plain values, cycles, and `__proto__`/`prototype`/`constructor` keys are rejected (`CONTACT_FIELDS`).
- **Shared defaults (`defaults`):** Pass `defaults` alongside `models` to share `states`, `idempotency`, `schema` (`fields` only; `modelName` stays per-model), `list`, `access`, and `hooks` across models (exported helper: `mergeModelDefaults(defaults, models)`). Models may omit `states` when `defaults.states` is provided, and override any section individually.
- **Optimistic locking:** `update`, `transition`, and `delete` require the latest `revision` and return `CONTACT_CONFLICT` on concurrent edits. `bulkContacts` returns ordered `{ status: 'success', result }` / `{ status: 'failed', id, error: { code, message } }` entries.
- **Hooks & sessions:** Models support `before`/`after` hooks per operation; states support `beforeEnter`/`afterEnter` and `beforeLeave`/`afterLeave`. Create lifecycle hooks (`hooks.create.before` / `hooks.create.after`) receive `ContactCreateChanges` with non-optional required fields, while `access.create`, update hooks, and state hooks receive `ContactChanges`. `ContactSession` types `session.user` as `User & Record<string, unknown>` so custom Better Auth user fields are accessible directly. Hooks must not return `boolean` values (`before` hooks throwing `APIError` rethrow as-is, while non-`APIError` throws or `boolean` returns fail with `CONTACT_HOOK_FAILED`). Keep external side effects in `after` hooks: mutations return `hooks: { status: 'completed' | 'failed' | 'skipped', failed }` (`skipped` when no `after` hook runs or on no-op `update`/`transition`, `failed` with `onHookError` invoked when any `after` hook throws or returns a `boolean`).
- **Maintenance API:** `auth.api.maintainContact` is a **server-only** API for `create`, `update`, `transition`, and `delete` (`{ operation: 'create', model, data, userId?, state?, idempotencyKey? }` creates records with optional `userId`/`state`/`idempotencyKey`, evaluating `resolve` only for omitted managed fields) that bypasses `access`, `guard`, rate limits, and `input: false` restrictions while keeping validation, revision checks, and hooks.
- **Type exports:** Key public `Contact*` types (`ContactOptions`, `ContactModel`, `ContactModelDefaults`, `ContactField`, `ContactResolveContext`, `ContactSession`, `ContactChanges`, `ContactCreateChanges`, `ContactHookStatus`, `ContactHookResult`, `ContactCreateResult`, `ContactListResult`, `ContactBulkResult`, `ContactMaintenanceBody`, etc.) are exported from `better-contact` and re-exported where applicable from `better-contact/client`.

## Idempotency

Retry protection is **enabled by default**. Protected models require an `idempotencyKey` (16–128 ASCII chars) on `create`:

```ts
await client.contact.report.create({
  idempotencyKey: crypto.randomUUID(),
  data: { targetId: 'post-1', reason: 'spam' },
})
```

- Retries with the same key and payload return `{ model, id, accepted: true, replayed: true }` without exposing record data or rerunning `after` hooks. Different payloads return `CONTACT_IDEMPOTENCY_CONFLICT`.
- Authenticated callers are scoped automatically by `userId`. For anonymous protected models, provide `idempotency: { anonymousScope: async ({ headers }) => ... }` using a verified visitor ID, or disable protection with `idempotency: false`.

## Schema Mapping & Limits

Customize table/column names and add a `user.id` foreign key per model via `schema`:

```ts
schema: {
  modelName: 'moderation_reports',
  fields: {
    userId: {
      fieldName: 'author_id',
      references: { model: 'user', field: 'id', onDelete: 'set null' },
    },
  },
}
```

Default limits (`limits`): `maxBytes` (`16 KiB`), `maxPage` (`100`), `maxBulk` (`50`, max `100`), and `createsPerMinute` (`60` per model per actor per instance; anonymous callers with `idempotency.anonymousScope` are bucketed per resolved scope, or set `createsPerMinute: false` to disable the in-process limiter when using a distributed `guard`).

## Development

```sh
vp install --frozen-lockfile
vp run check
```

[MIT](LICENSE), Copyright (c) 2026 Liry24.
