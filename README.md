# better-contact

Application-defined feedback, abuse reports, ratings, and inquiries for [Better Auth](https://www.better-auth.com/). Define your own fields, states, and access rules—each model maps to native database columns.

## Install

Requires **Node.js >= 22** and **Better Auth ^1.7.29** (`better-auth` and `@better-auth/core`).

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

> **Proxy / CORS note:** Preserve the `x-better-contact-date-paths` response header (`contactDateHeader`, exported from both `better-contact` and `better-contact/client`) through proxies and include it in `Access-Control-Expose-Headers` for cross-origin browsers so `contactClient` can restore `Date` values. Direct `auth.api.*` calls bypass HTTP date-metadata serialization limits and return native `Date` values directly.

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

If your `access.list` policy returns invalid scopes, `CONTACT_SCOPE` fails with `403`. Client queries are always ANDed with the policy scope, returning `{ model, records, hasMore, nextCursor, count? }` with URL-safe Base64url cursors:

```ts
import { buildContactListQuery } from 'better-contact/client'

const { data } = await client.contact.feedback.list(
  buildContactListQuery({
    filters: { state: 'received' },
    orderBy: { field: 'createdAt', direction: 'desc' },
    search: { field: 'message', term: 'keyboard' },
    count: true,
    limit: 20,
  }),
)
if (data?.hasMore && data.nextCursor) {
  // Fetch the next page with cursor: data.nextCursor
}
```

## Server Helpers: Presets, Policies & Guards

`better-contact` exports optional composable helpers (server-only; never bundled into `better-contact/client`):

```ts
import {
  composeGuards,
  contact,
  contactPolicy,
  defineStates,
  hmacAnonymousScope,
  publicForm,
  ticketWorkflow,
  turnstileGuard,
  userInquiry,
  userReference,
} from 'better-contact'
import { z } from 'zod'

const anonIpScope = hmacAnonymousScope({
  secret: process.env.CONTACT_SCOPE_SECRET!,
  cookie: 'visitor_id',
  ipHeader: 'x-forwarded-for',
})

export const auth = betterAuth({
  plugins: [
    contact({
      guard: composeGuards(turnstileGuard({ secret: process.env.TURNSTILE_SECRET!, skipAuthenticated: true })),
      rateLimitScope: anonIpScope,
      models: {
        feedback: publicForm({
          anonymousScope: anonIpScope,
          fields: { message: { type: 'string', validate: z.string().min(1) } },
        }),
        inquiry: userInquiry({
          fields: { subject: { type: 'string' }, body: { type: 'string' } },
          staffRoles: ['support'],
          editableInStates: ['open'],
        }),
        ticket: ticketWorkflow({
          staffRoles: ['support'],
          adminRoles: ['admin'],
          transitions: { open: ['in_progress', 'closed'], in_progress: ['resolved'] },
          fields: { title: { type: 'string' }, priority: { type: 'number' } },
          list: { filters: ['state', 'priority'], orderBy: ['createdAt', 'priority'], search: ['title'], count: true },
        }),
      },
    }),
  ],
})
```

- **Schema helpers:** `defineStates(['open', 'closed'])` marks the first key `{ default: true }`; `userReference('set null')` builds the `schema` foreign key to `user.id`.
- **Policy builders (`contactPolicy`, `allowAllScope`, `scopeIn`):** `anyone()`, `authenticated()`, `owner(ownerField?)`, `ownList(ownerField?)`, `role(roles, opts?)` / `roleList(roles, opts?)` / `staffOrOwnList(roles, opts?)` (comma-splitting disabled by default; opt in with `{ commaSeparated: true }`), `whenState(states)`, `transitionMap(map, { allowNoop? })`, and short-circuit async `all(...policies)` / `any(...policies)` (require at least one policy). `scopeIn(field, values)` supports up to **100** unique values (larger lists fail scope validation with `403 CONTACT_SCOPE`).
- **Guards & anonymous scopes:** `hmacAnonymousScope({ secret, cookie?, ipHeader?, extract?, includeUserAgent? })` returns a 64-char HMAC-SHA256 hex digest with domain-separated extractor/cookie/header tags; `turnstileGuard({ secret, header?, ipHeader?, timeoutMs?, maxTokenLength?, verifyUrl?, skipAuthenticated?, fetch? })` verifies tokens (default `maxTokenLength: 2048`) and fails closed with `403 CONTACT_TURNSTILE`; `composeGuards(...guards)` chains guards sequentially.
- **Presets:** `publicForm` requires either `anonymousScope` or `idempotency: false`; `userInquiry` links `user.id` with default `list` (`filters: ['state']`, `orderBy: ['createdAt', 'updatedAt']`, `count: true`), optional `staffRoles`, and validated `editableInStates`; `ticketWorkflow` provides staff triage, default `list` (`filters: ['state', 'userId']`, `orderBy: ['createdAt', 'updatedAt']`, `count: true`), `transitions`, and optional `adminRoles` delete access. All three presets explicitly close disallowed operations before merging `defaults.access`.

## Client Helpers & Reactive Queries

`better-contact/client` exports zero-dependency tree-shakeable helpers alongside `contactClient`:

- `createContactSubmitter(createFn, options?)`: manages `16–128` `idempotencyKey` generation, reuses the key on identical error retries, rotates on field changes or success, deduplicates concurrent identical submissions, fails concurrent modified submissions with `409 CONTACT_SUBMISSION_IN_FLIGHT`, and normalizes `replayed: true` / `output: 'failed'` (`record: null`, `revision: number | null`).
- `mutateContactRecord(record, mutateFn, conflictPolicy?)`: sends `{ id, revision }`, detects `409` / `CONTACT_CONFLICT`, and supports `onConflict: 'reload'` or `'retry'` (with `read` and optional `retryIf`).
- `applyContactBulkResult(records, items, bulkResult)`: positionally reconciles `update`, `transition`, and `delete` outcomes into a new `records` array and reports `failures`, `conflictIds`, and `outputFailedIds`.
- `buildContactListQuery(query?)`: converts flat filter objects or term arrays, strips `[%_\\]` and trims `search.term`, and drops empty/null cursors and `undefined` fields.

For reactive Nanostores queries, use the optional `better-contact/client/query` subpath (`nanostores` + `better-auth/client`):

```ts
import { createAuthClient } from 'better-auth/client'
import { contactClient } from 'better-contact/client'
import { contactQueryClient } from 'better-contact/client/query'
import type { auth } from './auth'

const client = createAuthClient({
  plugins: [contactClient<typeof auth>(), contactQueryClient<typeof auth>()],
})

const view = client.contactQuery.createListQuery(
  'ticket',
  { filters: { state: 'open' }, limit: 20 },
  { auth: 'required' }, // Or 'optional' for anonymous/public lists
)
// Subscribe via view.list; paginate/filter via view.setQuery, view.nextPage, view.prevPage (with view.hasPrev), view.resetPage, view.refetch, view.dispose
```

List queries automatically invalidate on `/contact/(?:.../)?(?:create|update|transition|delete|bulk)` mutations via `atomListeners`.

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
- **Hooks & sessions:** Models support `before`/`after` hooks per operation; states support `beforeEnter`/`afterEnter` and `beforeLeave`/`afterLeave`. Create lifecycle hooks (`hooks.create.before` / `hooks.create.after`) receive `ContactCreateChanges` with non-optional required fields, while `access.create`, update hooks, and state hooks receive `ContactChanges`. `ContactSession` types `session.user` as `User & Record<string, unknown>` so custom Better Auth user fields are accessible directly. Hooks must not return `boolean` values (`before` hooks throwing `APIError` rethrow as-is, while non-`APIError` throws or `boolean` returns fail with `CONTACT_HOOK_FAILED`). Keep external side effects in `after` hooks: mutations return `hooks: { status: 'completed' | 'failed' | 'skipped', failed }` (`skipped` when no `after` hook runs or on no-op `update`/`transition`, `failed` with `logger.error` logged and `onHookError` invoked with `{ model, operation, id, hook, error }` where `hook` is typed as `ContactAfterHook`).
- **Maintenance API:** `auth.api.maintainContact` is a **server-only** API for `create`, `update`, `transition`, and `delete` (`{ operation: 'create', model, data, userId?, state?, idempotencyKey? }` creates records with optional `userId`/`state`/`idempotencyKey`, evaluating `resolve` only for omitted managed fields) that bypasses `access`, `guard`, rate limits, and `input: false` restrictions while keeping validation, revision checks, and hooks.
- **Type exports:** Key public `Contact*` types (`ContactOptions`, `ContactModel`, `ContactModelDefaults`, `ContactField`, `ContactResolveContext`, `ContactSession`, `ContactChanges`, `ContactCreateChanges`, `ContactAfterHook`, `ContactHookStatus`, `ContactHookResult`, `ContactCreateResult`, `ContactListResult`, `ContactBulkResult`, `ContactMaintenanceBody`, etc.) are exported from `better-contact` and re-exported where applicable from `better-contact/client`.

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
- Use `rateLimitScope` (top-level, `defaults.rateLimitScope`, or per-model) to configure anonymous rate-limit bucketing independently from `idempotency.anonymousScope` (including on `idempotency: false` models). When a verified idempotency replay matches, `options.guard` (such as single-use Turnstile checks) is skipped so retries after network timeouts do not fail.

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
