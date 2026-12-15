# better-feedback

Application-defined feedback, abuse reports, ratings, and inquiries for [Better Auth](https://www.better-auth.com/). Define your own fields, states, and access rules—each model maps to native database columns.

## Install

Requires **Node.js >= 22** and **Better Auth ^1.7.29** (`better-auth` and `@better-auth/core`).

```sh
npm install better-feedback
```

## Quick Start

### 1. Add the server plugin

```ts
import { betterAuth } from 'better-auth'
import { feedback } from 'better-feedback'
import { z } from 'zod'

export const auth = betterAuth({
  plugins: [
    feedback({
      models: {
        suggestion: {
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

This creates a `feedback_suggestion` table with your fields plus `id`, `userId`, `state`, `revision`, `createdAt`, and `updatedAt`. Standard Schema validators (Zod, Valibot, etc.) are supported.

### 2. Call from the client

```ts
import { createAuthClient } from 'better-auth/client'
import { feedbackClient } from 'better-feedback/client'
import type { auth } from './auth'

const client = createAuthClient({
  plugins: [feedbackClient<typeof auth>()],
})

const { data, error } = await client.feedback.suggestion.create({
  data: { message: 'Please add keyboard shortcuts' },
})
```

On the server, call `auth.api.suggestionCreateFeedback({ body: { data }, headers })` or the generic `auth.api.createFeedback({ body: { model: 'suggestion', data }, headers })`. Both enforce the same validation and access policies as HTTP.

> **Proxy / CORS note:** Preserve the `x-better-feedback-date-paths` response header (`feedbackDateHeader`, exported from both `better-feedback` and `better-feedback/client`) through proxies and include it in `Access-Control-Expose-Headers` for cross-origin browsers so `feedbackClient` can restore `Date` values. Direct `auth.api.*` calls bypass HTTP date-metadata serialization limits and return native `Date` values directly.

## Access Control & Listing

**Everything is denied by default**, including reading your own submission. Configure `access` callbacks (`create`, `read`, `update`, `transition`, `delete`, `list`) per model. Policies fail closed: returning `false` (or throwing a non-`APIError`) denies the operation (`403 FEEDBACK_ACCESS_DENIED` on `create`/`list` and idempotency replay; `404 FEEDBACK_NOT_FOUND` on record-scoped `read`/`update`/`transition`/`delete`), while throwing an explicit `APIError` preserves that error as-is.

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

If your `access.list` policy returns invalid scopes, `FEEDBACK_SCOPE` fails with `403`. Client queries are always ANDed with the policy scope, returning `{ model, records, hasMore, nextCursor, count? }` with URL-safe Base64url cursors:

```ts
import { buildFeedbackListQuery } from 'better-feedback/client'

const { data } = await client.feedback.suggestion.list(
  buildFeedbackListQuery({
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

`better-feedback` exports optional composable helpers (server-only; never bundled into `better-feedback/client`):

```ts
import {
  composeGuards,
  feedback,
  feedbackPolicy,
  defineStates,
  hmacAnonymousScope,
  publicForm,
  ticketWorkflow,
  turnstileGuard,
  userInquiry,
  userReference,
} from 'better-feedback'
import { z } from 'zod'

const anonIpScope = hmacAnonymousScope({
  secret: process.env.FEEDBACK_SCOPE_SECRET!,
  cookie: 'visitor_id',
  ipHeader: 'x-forwarded-for',
})

export const auth = betterAuth({
  plugins: [
    feedback({
      guard: composeGuards(turnstileGuard({ secret: process.env.TURNSTILE_SECRET!, skipAuthenticated: true })),
      rateLimitScope: anonIpScope,
      models: {
        report: publicForm({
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
- **Policy builders (`feedbackPolicy`, `allowAllScope`, `scopeIn`):** `anyone()`, `authenticated()`, `owner(ownerField?)`, `ownList(ownerField?)`, `role(roles, opts?)` / `roleList(roles, opts?)` / `staffOrOwnList(roles, opts?)` (comma-splitting disabled by default; opt in with `{ commaSeparated: true }`), `whenState(states)`, `transitionMap(map, { allowNoop? })`, and short-circuit async `all(...policies)` / `any(...policies)` (require at least one policy). `scopeIn(field, values)` supports up to **100** unique values (larger lists fail scope validation with `403 FEEDBACK_SCOPE`).
- **Guards & anonymous scopes:** `hmacAnonymousScope({ secret, cookie?, ipHeader?, extract?, includeUserAgent? })` returns a 64-char HMAC-SHA256 hex digest with domain-separated extractor/cookie/header tags; `turnstileGuard({ secret, header?, ipHeader?, timeoutMs?, maxTokenLength?, verifyUrl?, skipAuthenticated?, fetch? })` verifies tokens (default `maxTokenLength: 2048`) and fails closed with `403 FEEDBACK_TURNSTILE`; `composeGuards(...guards)` chains guards sequentially.
- **Presets:** `publicForm` requires either `anonymousScope` or `idempotency: false`; `userInquiry` links `user.id` with default `list` (`filters: ['state']`, `orderBy: ['createdAt', 'updatedAt']`, `count: true`), optional `staffRoles`, and validated `editableInStates`; `ticketWorkflow` provides staff triage, default `list` (`filters: ['state', 'userId']`, `orderBy: ['createdAt', 'updatedAt']`, `count: true`), `transitions`, and optional `adminRoles` delete access. All three presets explicitly close disallowed operations before merging `defaults.access`.

## Client Helpers & Reactive Queries

`better-feedback/client` exports zero-dependency tree-shakeable helpers alongside `feedbackClient`:

- `createFeedbackSubmitter(createFn, options?)`: manages `16–128` `idempotencyKey` generation, reuses the key on identical error retries, rotates on field changes or success, deduplicates concurrent identical submissions, fails concurrent modified submissions with `409 FEEDBACK_SUBMISSION_IN_FLIGHT`, and normalizes `replayed: true` / `output: 'failed'` (`record: null`, `revision: number | null`).
- `mutateFeedbackRecord(record, mutateFn, conflictPolicy?)`: sends `{ id, revision }`, detects `409` / `FEEDBACK_CONFLICT`, and supports `onConflict: 'reload'` or `'retry'` (with `read` and optional `retryIf`).
- `applyFeedbackBulkResult(records, items, bulkResult)`: positionally reconciles `update`, `transition`, and `delete` outcomes into a new `records` array and reports `failures`, `conflictIds`, and `outputFailedIds`.
- `buildFeedbackListQuery(query?)`: converts flat filter objects or term arrays, strips `[%_\\]` and trims `search.term`, and drops empty/null cursors and `undefined` fields.

For reactive Nanostores queries, use the optional `better-feedback/client/query` subpath (`nanostores` + `better-auth/client`):

```ts
import { createAuthClient } from 'better-auth/client'
import { feedbackClient } from 'better-feedback/client'
import { feedbackQueryClient } from 'better-feedback/client/query'
import type { auth } from './auth'

const client = createAuthClient({
  plugins: [feedbackClient<typeof auth>(), feedbackQueryClient<typeof auth>()],
})

const view = client.feedbackQuery.createListQuery(
  'ticket',
  { filters: { state: 'open' }, limit: 20 },
  { auth: 'required' }, // Or 'optional' for anonymous/public lists
)
// Subscribe via view.list; paginate/filter via view.setQuery, view.nextPage, view.prevPage (with view.hasPrev), view.resetPage, view.refetch, view.dispose
```

List queries automatically invalidate on `/feedback/(?:.../)?(?:create|update|transition|delete|bulk)` mutations via `atomListeners`.

## Operations & Lifecycle

| Client (`client.feedback.*`) | Server (`auth.api.*`) | Input |
| --- | --- | --- |
| `create` | `createFeedback` | `{ model, data, idempotencyKey? }` |
| `read` | `readFeedback` | `{ model, id }` |
| `list` | `listFeedback` | `{ model, limit?, cursor?, filters?, orderBy?, search?, count? }` |
| `update` | `updateFeedback` | `{ model, id, revision, data }` |
| `transition` | `transitionFeedback` | `{ model, id, revision, state }` |
| `delete` | `deleteFeedback` | `{ model, id, revision }` |
| `bulk` | `bulkFeedback` | `{ items: [{ operation, model, id, revision, ... }] }` |

Every operation also has a model-bound shortcut (e.g. `client.feedback.suggestion.transition`, `auth.api.suggestionTransitionFeedback`) that omits `model`.

- **Field & model validation:** Each `FeedbackField` accepts either the `validate` Standard Schema shorthand or `validator: { input, output }` (mutually exclusive). Fields with `input: false` may define `resolve: ({ headers, session, ... }) => ...` (evaluated on `create` after `prepare`, `access`, `guard`, and replay checks in declaration order; skipped on idempotency replay and excluded from the submission fingerprint). Models also accept a cross-field `validate?: StandardSchemaV1` schema checked after field resolution/size checks on `create` and against `{ ...record, ...changes }` on non-empty `update`s (`400 FEEDBACK_VALIDATION`).
- **JSON normalization:** In `type: 'json'` fields without a custom `transform.input`, own enumerable plain-object properties with `undefined` values are recursively omitted before storage and idempotency fingerprinting, while `undefined` array elements (`[undefined]`), non-plain values, cycles, and `__proto__`/`prototype`/`constructor` keys are rejected (`FEEDBACK_FIELDS`).
- **Shared defaults (`defaults`):** Pass `defaults` alongside `models` to share `states`, `idempotency`, `schema` (`fields` only; `modelName` stays per-model), `list`, `access`, and `hooks` across models (exported helper: `mergeModelDefaults(defaults, models)`). Models may omit `states` when `defaults.states` is provided, and override any section individually.
- **Optimistic locking:** `update`, `transition`, and `delete` require the latest `revision` and return `FEEDBACK_CONFLICT` on concurrent edits. `bulkFeedback` returns ordered `{ status: 'success', result }` / `{ status: 'failed', id, error: { code, message } }` entries.
- **Hooks & sessions:** Models support `before`/`after` hooks per operation; states support `beforeEnter`/`afterEnter` and `beforeLeave`/`afterLeave`. Create lifecycle hooks (`hooks.create.before` / `hooks.create.after`) receive `FeedbackCreateChanges` with non-optional required fields, while `access.create`, update hooks, and state hooks receive `FeedbackChanges`. `FeedbackSession` types `session.user` as `User & Record<string, unknown>` so custom Better Auth user fields are accessible directly. Hooks must not return `boolean` values (`before` hooks throwing `APIError` rethrow as-is, while non-`APIError` throws or `boolean` returns fail with `FEEDBACK_HOOK_FAILED`). Keep external side effects in `after` hooks: mutations return `hooks: { status: 'completed' | 'failed' | 'skipped', failed }` (`skipped` when no `after` hook runs or on no-op `update`/`transition`, `failed` with `logger.error` logged and `onHookError` invoked with `{ model, operation, id, hook, error }` where `hook` is typed as `FeedbackAfterHook`).
- **Maintenance API:** `auth.api.maintainFeedback` is a **server-only** API for `create`, `update`, `transition`, and `delete` (`{ operation: 'create', model, data, userId?, state?, idempotencyKey? }` creates records with optional `userId`/`state`/`idempotencyKey`, evaluating `resolve` only for omitted managed fields) that bypasses `access`, `guard`, rate limits, and `input: false` restrictions while keeping validation, revision checks, and hooks.
- **Type exports:** Key public `Feedback*` types (`FeedbackOptions`, `FeedbackModel`, `FeedbackModelDefaults`, `FeedbackField`, `FeedbackResolveContext`, `FeedbackSession`, `FeedbackChanges`, `FeedbackCreateChanges`, `FeedbackAfterHook`, `FeedbackHookStatus`, `FeedbackHookResult`, `FeedbackCreateResult`, `FeedbackListResult`, `FeedbackBulkResult`, `FeedbackMaintenanceBody`, etc.) are exported from `better-feedback` and re-exported where applicable from `better-feedback/client`.

## Idempotency

Retry protection is **enabled by default**. Protected models require an `idempotencyKey` (16–128 ASCII chars) on `create`:

```ts
await client.feedback.report.create({
  idempotencyKey: crypto.randomUUID(),
  data: { targetId: 'post-1', reason: 'spam' },
})
```

- Retries with the same key and payload return `{ model, id, accepted: true, replayed: true }` without exposing record data or rerunning `after` hooks. Different payloads return `FEEDBACK_IDEMPOTENCY_CONFLICT`.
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
