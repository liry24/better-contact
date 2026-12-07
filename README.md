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
              validator: {
                input: z.string().trim().min(1).max(2000),
              },
            },
            priority: {
              type: 'number',
              input: false, // Server-managed field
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

> **Proxy / CORS note:** Preserve the `x-better-contact-dates` response header through proxies and CORS so the client can restore `Date` values.

## Access Control & Listing

**Everything is denied by default**, including reading your own submission. Configure `access` callbacks (`create`, `read`, `update`, `transition`, `delete`, `list`) per model.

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

Client queries are always ANDed with the policy scope:

```ts
const { data } = await client.contact.feedback.list({
  filters: [{ field: 'state', value: 'received' }],
  orderBy: { field: 'createdAt', direction: 'desc' },
  search: { field: 'message', term: 'keyboard' },
  count: true,
  limit: 20,
})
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

- **Optimistic locking:** `update`, `transition`, and `delete` require the latest `revision` and return `CONTACT_CONFLICT` on concurrent edits.
- **Hooks:** Models support `before`/`after` hooks per operation; states support `beforeEnter`/`afterEnter` and `beforeLeave`/`afterLeave`. Keep external side effects in `after` hooks (they are best-effort and never roll back a saved write).
- **Maintenance API:** `auth.api.maintainContact` is a **server-only** API for `update`, `transition`, and `delete` that bypasses `access` policies and allows `input: false` fields while keeping validation, revision checks, and hooks.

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

Default limits (`limits`): `maxBytes` (`16 KiB`), `maxPage` (`100`), `maxBulk` (`50`, max `100`), and `createsPerMinute` (`60` per model per actor per instance). Use `guard` for shared cross-instance rate limiting.

## Development

```sh
vp install --frozen-lockfile
vp run check
```

MIT licensed.
