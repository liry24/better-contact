/*
This oracle owns Better Auth plugin assembly, public re-exports, strict Zod request schemas, `resolveActor` and
`respond` adapters, `serial` ID propagation, model-bound route synthesis, sequential `bulk` execution/error
fallback, and server-only `maintain` exposure in `packages/better-feedback/src/index.ts`.

```ts
const plugin = feedback({ models: { bug_report: { ... } } })
// exposes /feedback/*, /feedback/bug-report/*, and server-only auth.api.maintainFeedback
```

Why naive endpoint wrappers break here: strict object schemas must block mass-assignment and model spoofing on
bound routes, HTTP calls must resolve authoritative sessions and encode response Date headers only when `ctx.request`
is present, `bulk` must isolate per-item failures with structured fallbacks without aborting earlier or later items,
and `maintain` must remain HTTP-unreachable (404) while executing `managed = true` with zero caller session/headers.

The laws.
1. `index/assembly-and-body-schemas`: `feedback()` preserves all 14 public re-exports, merges `defaults` without
   mutating caller options, conditionally registers `submissionFields` in `schema`, wires `/feedback/*` and
   camelCased `/feedback/<kebab-model>/*` POST endpoints with `metadata: { noStore: true }`, omits model-bound
   `maintain`, keeps `maintainFeedback` off HTTP (`404`), and enforces exact Zod bounds across all schemas.
2. `index/endpoints-respond-dispatch-and-bulk-maintain`: Generic and model-bound HTTP endpoints resolve
   authoritative sessions, clone headers, conditionally encode Date & CORS expose headers iff `ctx.request` exists,
   enforce `managed = false`, propagate `generateId === 'serial'`, forward `logger`, execute `bulk` sequentially with
   `APIError`/fallback error shaping, and run `maintainFeedback` with `managed = true` and null session/empty headers.

How the oracle knows.
Independent specification models verify module exports, schema structure, Zod `safeParse` outcomes, and direct
in-memory `plugin.endpoints` calls (plus a live `betterAuth` HTTP 404 check) against compiled `index.ts`.

Limits.
Rate limiting, state transitions, and DB SQL dialects are verified in `service-transitions.oracle.test.ts` and
`test/integration/d1.test.ts`.
*/
import { DatabaseSync } from 'node:sqlite'

import type { DBAdapter } from '@better-auth/core/db/adapter'
import { oracleProperty } from '@tanstack/oracles'
import { betterAuth } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { getMigrations } from 'better-auth/db/migration'

import { composeGuards, hmacAnonymousScope, turnstileGuard } from '../../packages/better-feedback/src/guards'
import { allowAllScope, feedbackPolicy, scopeIn } from '../../packages/better-feedback/src/policy'
import {
    defineStates,
    publicForm,
    ticketWorkflow,
    userInquiry,
    userReference,
} from '../../packages/better-feedback/src/presets'
import { mergeModelDefaults } from '../../packages/better-feedback/src/schema'
import type { FeedbackModels } from '../../packages/better-feedback/src/types'
import { feedbackDateHeader } from '../../packages/better-feedback/src/wire'
import {
    createMemoryDb,
    createTestLogger,
    errorClass,
    fc,
    replaceAt,
    SEEDS,
    toOutcome,
    traceCheck,
    weighted,
    type Arbitrary,
    type Entry,
    type Observe,
} from './support'

type IndexModule = typeof import('../../packages/better-feedback/src/index')

interface DirectEndpointFn {
    (ctx: Record<string, unknown>): Promise<unknown>
    path?: string
    options: {
        method?: string
        metadata?: { noStore?: boolean }
        use?: unknown[]
        body: { safeParse: (value: unknown) => { success: boolean } }
    }
}

function unwrapCall(r: Record<string, unknown>) {
    return 'returned' in r ? (r.returned as { headers: Headers; response: Record<string, unknown> }) : undefined
}

function statusOf(r: Record<string, unknown>) {
    return 'returned' in r ? 200 : 'statusCode' in r ? r.statusCode : undefined
}

function rawDateIn(rec: unknown) {
    return Boolean(rec && typeof rec === 'object' && 'due' in rec && rec.due instanceof Date)
}

function requireAuth(ctx: { session: unknown }) {
    return ctx.session !== null
}

function failingAfter() {
    throw new Error('after hook failure')
}

async function loadIndex(observe: Observe): Promise<IndexModule | undefined> {
    try {
        return await import('../../packages/better-feedback/src/index')
    } catch (error) {
        observe('module load', { threw: errorClass(error) })
        return undefined
    }
}

async function settledEndpoint(run: () => Promise<unknown>): Promise<Record<string, unknown>> {
    try {
        return { returned: await run() }
    } catch (error) {
        return toOutcome(error)
    }
}

async function tryEndpoint<T>(run: () => Promise<T>, observe: Observe, checkpoint: string): Promise<T | undefined> {
    try {
        return await run()
    } catch (error) {
        observe(checkpoint, toOutcome(error))
        return undefined
    }
}

function safeFeedback<T>(run: () => T, observe: Observe, checkpoint: string): T | undefined {
    try {
        return run()
    } catch (error) {
        observe(checkpoint, toOutcome(error))
        return undefined
    }
}

function makeSession(id: string) {
    return {
        session: {
            id: `sess_${id}`,
            userId: id,
            expiresAt: new Date(1_800_000_000_000),
            token: `tok_${id}`,
            createdAt: new Date(1_700_000_000_000),
            updatedAt: new Date(1_700_000_000_000),
        },
        user: {
            id,
            email: `${id}@example.com`,
            emailVerified: true,
            name: id,
            createdAt: new Date(1_700_000_000_000),
            updatedAt: new Date(1_700_000_000_000),
        },
    }
}

const VALID_KEY_1 = 'plugin_oracle_valid_key_0001'
const VALID_KEY_2 = 'plugin_oracle_valid_key_0002'
const VALID_KEY_3 = 'plugin_oracle_valid_key_0003'

type AssemblyScenario = 'reexports-and-plugin' | 'generic-schemas' | 'bound-schemas' | 'http-maintain-404'

const assemblyScenarios: readonly AssemblyScenario[] = [
    'reexports-and-plugin',
    'generic-schemas',
    'bound-schemas',
    'http-maintain-404',
]

interface AssemblyHistory {
    readonly scenario: AssemblyScenario
    readonly mutateRequestExpose: boolean
}

const assemblyHistoryArb: Arbitrary<AssemblyHistory> = fc.record({
    scenario: weighted(
        [10, fc.constantFrom<AssemblyScenario>('reexports-and-plugin', 'generic-schemas', 'bound-schemas')],
        [2, fc.constant('http-maintain-404' as const)],
    ),
    mutateRequestExpose: fc.boolean(),
})

function buildAssemblyModel(history: AssemblyHistory): Entry[] {
    switch (history.scenario) {
        case 'reexports-and-plugin':
            return [
                ['reexportsIdentityMatch', true],
                ['pluginId', 'feedback'],
                [
                    'defaultsMergedNonMutating',
                    {
                        mergedStatesAndListPresent: true,
                        callerModelUnmutated: true,
                        bugReportHasSubmissionToken: true,
                        simpleNoteOmitsSubmissionToken: true,
                    },
                ],
                [
                    'genericEndpointsOk',
                    {
                        routesAndMetaOk: true,
                        maintainNoPathAndPost: true,
                        noBoundMaintain: true,
                    },
                ],
                ['boundEndpointsOk', true],
            ]

        case 'generic-schemas':
        case 'bound-schemas': {
            const bound = history.scenario === 'bound-schemas'
            return [
                [
                    'identifierAndModelBounds',
                    {
                        emptyRejected: true,
                        min1Ok: true,
                        max128Ok: true,
                        over128Rejected: true,
                        nonStringRejected: true,
                        boundOmitsModelOk: bound,
                        boundRejectsModelProp: true,
                        genericRequiresModel: true,
                    },
                ],
                [
                    'revisionAndStrictBounds',
                    {
                        negRejected: true,
                        zeroOk: true,
                        floatRejected: true,
                        maxSafeMinusOneOk: true,
                        maxSafeRejected: true,
                        extraKeysAllRejected: true,
                        createIdemTypesChecked: true,
                    },
                ],
                [
                    'listSchemaBounds',
                    {
                        cursorEmptyRejected: true,
                        cursor1Ok: true,
                        cursor8192Ok: true,
                        cursor8193Rejected: true,
                        limitZeroRejected: true,
                        limitNegRejected: true,
                        limitFloatRejected: true,
                        limit1Ok: true,
                        filters20Ok: true,
                        filters21Rejected: true,
                        filtersBadOpRejected: true,
                        filtersAllOpsOk: true,
                        filtersStringBoundsOk: true,
                        filtersNumberBoundsOk: true,
                        filtersScalarsOk: true,
                        filtersStrArrBoundsOk: true,
                        filtersNumArrBoundsOk: true,
                        filtersObjValueRejected: true,
                        filtersExtraKeyRejected: true,
                        orderByBoundsOk: true,
                        searchBoundsOk: true,
                        countBoundsOk: true,
                    },
                ],
                [
                    'bulkAndMaintainSchemaBounds',
                    {
                        bulkEmptyRejected: true,
                        bulk1Ok: true,
                        bulkMaxOk: true,
                        bulkOverMaxRejected: true,
                        bulkUnknownOpRejected: true,
                        bulkExtraKeyRejected: true,
                        maintainCreateUserBoundsOk: true,
                        maintainCreateStateBoundsOk: true,
                        maintainCreateIdemBoundsOk: true,
                        maintainOpsUnionOk: true,
                        maintainExtraRejected: true,
                    },
                ],
            ]
        }

        case 'http-maintain-404':
            return [
                [
                    'httpMaintainUnexposed',
                    {
                        httpStatus: 404,
                        apiMaintainExposed: true,
                        httpCreateWithValidOriginReachable: true,
                    },
                ],
            ]

        default:
            throw new Error(`Unhandled assembly scenario: ${String(history.scenario)}`)
    }
}

async function driveReexportsAndPlugin(mod: IndexModule, observe: Observe): Promise<void> {
    observe(
        'reexportsIdentityMatch',
        mod.composeGuards === composeGuards &&
            mod.hmacAnonymousScope === hmacAnonymousScope &&
            mod.turnstileGuard === turnstileGuard &&
            mod.allowAllScope === allowAllScope &&
            mod.feedbackPolicy === feedbackPolicy &&
            mod.scopeIn === scopeIn &&
            mod.defineStates === defineStates &&
            mod.publicForm === publicForm &&
            mod.ticketWorkflow === ticketWorkflow &&
            mod.userInquiry === userInquiry &&
            mod.userReference === userReference &&
            mod.mergeModelDefaults === mergeModelDefaults &&
            mod.feedbackDateHeader === feedbackDateHeader &&
            typeof mod.feedback === 'function',
    )

    const rawModels = {
        bug_report_item: {
            fields: { title: { type: 'string' as const } },
        },
        simple_note: {
            idempotency: false as const,
            states: { open: { default: true } },
            fields: { note: { type: 'string' as const } },
        },
    }
    const plugin = safeFeedback(
        () =>
            mod.feedback({
                defaults: {
                    states: { queued: { default: true }, closed: {} },
                    list: { count: true },
                },
                models: rawModels,
            }),
        observe,
        'pluginId',
    )
    if (!plugin) return
    observe('pluginId', plugin.id)

    const merged = plugin.options?.models
    const bugSchemaFields = plugin.schema?.feedback_bug_report_item?.fields
    const noteSchemaFields = plugin.schema?.feedback_simple_note?.fields
    observe('defaultsMergedNonMutating', {
        mergedStatesAndListPresent:
            merged?.bug_report_item?.states !== undefined &&
            'queued' in merged.bug_report_item.states &&
            merged.bug_report_item.list?.count &&
            merged.simple_note?.list?.count,
        callerModelUnmutated: !('states' in rawModels.bug_report_item) && !('list' in rawModels.bug_report_item),
        bugReportHasSubmissionToken: bugSchemaFields !== undefined && 'submissionToken' in bugSchemaFields,
        simpleNoteOmitsSubmissionToken: noteSchemaFields !== undefined && !('submissionToken' in noteSchemaFields),
    })

    const eps = (plugin.endpoints ?? {}) as unknown as Record<string, DirectEndpointFn | undefined>
    const genericOps = [
        ['createFeedback', '/feedback/create'],
        ['readFeedback', '/feedback/read'],
        ['listFeedback', '/feedback/list'],
        ['updateFeedback', '/feedback/update'],
        ['transitionFeedback', '/feedback/transition'],
        ['deleteFeedback', '/feedback/delete'],
        ['bulkFeedback', '/feedback/bulk'],
    ] as const
    const routesAndMetaOk = genericOps.every(([key, path]) => {
        const ep = eps[key]
        return ep?.path === path && ep.options?.method === 'POST' && ep.options?.metadata?.noStore === true
    })
    const maintainEp = eps.maintainFeedback
    observe('genericEndpointsOk', {
        routesAndMetaOk,
        maintainNoPathAndPost: maintainEp?.path === undefined && maintainEp?.options?.method === 'POST',
        noBoundMaintain: !('bugReportItemMaintainFeedback' in eps) && !('simpleNoteMaintainFeedback' in eps),
    })

    const boundChecks = [
        ['bugReportItemCreateFeedback', '/feedback/bug-report-item/create'],
        ['bugReportItemReadFeedback', '/feedback/bug-report-item/read'],
        ['bugReportItemListFeedback', '/feedback/bug-report-item/list'],
        ['bugReportItemUpdateFeedback', '/feedback/bug-report-item/update'],
        ['bugReportItemTransitionFeedback', '/feedback/bug-report-item/transition'],
        ['bugReportItemDeleteFeedback', '/feedback/bug-report-item/delete'],
        ['bugReportItemBulkFeedback', '/feedback/bug-report-item/bulk'],
        ['simpleNoteCreateFeedback', '/feedback/simple-note/create'],
        ['simpleNoteBulkFeedback', '/feedback/simple-note/bulk'],
    ] as const
    observe(
        'boundEndpointsOk',
        boundChecks.every(([key, path]) => {
            const ep = eps[key]
            return ep?.path === path && ep.options?.method === 'POST' && ep.options?.metadata?.noStore === true
        }),
    )
}

function driveSchemas(mod: IndexModule, bound: boolean, observe: Observe): void {
    const safeParseBody = (ep: DirectEndpointFn | undefined, value: unknown): boolean => {
        if (!ep?.options?.body?.safeParse) return false
        try {
            return ep.options.body.safeParse(value).success
        } catch (error) {
            observe('schemaSafeParseThrew', errorClass(error))
            return false
        }
    }
    const plugin = safeFeedback(
        () =>
            mod.feedback({
                limits: { maxBulk: 3 },
                models: {
                    bug_report_item: {
                        states: { open: { default: true }, closed: {} },
                        fields: { title: { type: 'string' } },
                    },
                },
            }),
        observe,
        'identifierAndModelBounds',
    )
    if (!plugin) return
    const eps = (plugin.endpoints ?? {}) as unknown as Record<string, DirectEndpointFn | undefined>
    const createEp = eps[bound ? 'bugReportItemCreateFeedback' : 'createFeedback']
    const readEp = eps[bound ? 'bugReportItemReadFeedback' : 'readFeedback']
    const listEp = eps[bound ? 'bugReportItemListFeedback' : 'listFeedback']
    const updateEp = eps[bound ? 'bugReportItemUpdateFeedback' : 'updateFeedback']
    const transitionEp = eps[bound ? 'bugReportItemTransitionFeedback' : 'transitionFeedback']
    const deleteEp = eps[bound ? 'bugReportItemDeleteFeedback' : 'deleteFeedback']
    const bulkEp = eps[bound ? 'bugReportItemBulkFeedback' : 'bulkFeedback']
    const maintainEp = eps.maintainFeedback

    const requiredEps = [
        createEp,
        readEp,
        listEp,
        updateEp,
        transitionEp,
        deleteEp,
        bulkEp,
        maintainEp,
        eps.bugReportItemReadFeedback,
        eps.readFeedback,
    ]
    if (requiredEps.some((ep) => typeof ep?.options?.body?.safeParse !== 'function')) {
        observe('identifierAndModelBounds', { schemaMissing: true })
        return
    }

    const m = bound ? {} : { model: 'bug_report_item' }
    const m1 = bound ? {} : { model: 'a' }
    const m128 = bound ? {} : { model: 'a'.repeat(128) }
    const m129 = bound ? {} : { model: 'a'.repeat(129) }

    observe('identifierAndModelBounds', {
        emptyRejected:
            (bound || !safeParseBody(createEp, { model: '', data: {} })) &&
            !safeParseBody(readEp, { ...m, id: '' }) &&
            !safeParseBody(transitionEp, { ...m, id: '1', revision: 0, state: '' }),
        min1Ok:
            (bound || safeParseBody(createEp, { ...m1, data: {} })) &&
            safeParseBody(readEp, { ...m1, id: '1' }) &&
            safeParseBody(transitionEp, { ...m, id: '1', revision: 0, state: 's' }),
        max128Ok:
            (bound || safeParseBody(createEp, { ...m128, data: {} })) &&
            safeParseBody(readEp, { ...m, id: 'b'.repeat(128) }) &&
            safeParseBody(transitionEp, { ...m, id: '1', revision: 0, state: 'c'.repeat(128) }),
        over128Rejected:
            (bound || !safeParseBody(createEp, { ...m129, data: {} })) &&
            !safeParseBody(readEp, { ...m, id: 'b'.repeat(129) }) &&
            !safeParseBody(transitionEp, { ...m, id: '1', revision: 0, state: 'c'.repeat(129) }),
        nonStringRejected: !safeParseBody(readEp, { ...m, id: 123 }),
        boundOmitsModelOk: safeParseBody(createEp, { data: {} }),
        boundRejectsModelProp: !safeParseBody(eps.bugReportItemReadFeedback, { model: 'bug_report_item', id: '1' }),
        genericRequiresModel: !safeParseBody(eps.readFeedback, { id: '1' }),
    })

    const maxRev = Number.MAX_SAFE_INTEGER - 1
    observe('revisionAndStrictBounds', {
        negRejected:
            !safeParseBody(updateEp, { ...m, id: '1', revision: -1, data: {} }) &&
            !safeParseBody(transitionEp, { ...m, id: '1', revision: -1, state: 'open' }) &&
            !safeParseBody(deleteEp, { ...m, id: '1', revision: -1 }),
        zeroOk:
            safeParseBody(updateEp, { ...m, id: '1', revision: 0, data: {} }) &&
            safeParseBody(transitionEp, { ...m, id: '1', revision: 0, state: 'open' }) &&
            safeParseBody(deleteEp, { ...m, id: '1', revision: 0 }),
        floatRejected:
            !safeParseBody(updateEp, { ...m, id: '1', revision: 1.5, data: {} }) &&
            !safeParseBody(deleteEp, { ...m, id: '1', revision: 1.5 }),
        maxSafeMinusOneOk:
            safeParseBody(updateEp, { ...m, id: '1', revision: maxRev, data: {} }) &&
            safeParseBody(deleteEp, { ...m, id: '1', revision: maxRev }),
        maxSafeRejected:
            !safeParseBody(updateEp, { ...m, id: '1', revision: Number.MAX_SAFE_INTEGER, data: {} }) &&
            !safeParseBody(deleteEp, { ...m, id: '1', revision: Number.MAX_SAFE_INTEGER }),
        extraKeysAllRejected:
            !safeParseBody(createEp, { ...m, data: {}, extra: 1 }) &&
            !safeParseBody(readEp, { ...m, id: '1', extra: 1 }) &&
            !safeParseBody(listEp, { ...m, extra: 1 }) &&
            !safeParseBody(updateEp, { ...m, id: '1', revision: 0, data: {}, extra: 1 }) &&
            !safeParseBody(transitionEp, { ...m, id: '1', revision: 0, state: 'open', extra: 1 }) &&
            !safeParseBody(deleteEp, { ...m, id: '1', revision: 0, extra: 1 }),
        createIdemTypesChecked:
            safeParseBody(createEp, { ...m, data: {}, idempotencyKey: 'key' }) &&
            !safeParseBody(createEp, { ...m, data: {}, idempotencyKey: 123 }),
    })

    const allOps = [undefined, 'eq', 'ne', 'in', 'lt', 'lte', 'gt', 'gte'] as const
    observe('listSchemaBounds', {
        cursorEmptyRejected: !safeParseBody(listEp, { ...m, cursor: '' }),
        cursor1Ok: safeParseBody(listEp, { ...m, cursor: 'a' }),
        cursor8192Ok: safeParseBody(listEp, { ...m, cursor: 'c'.repeat(8_192) }),
        cursor8193Rejected: !safeParseBody(listEp, { ...m, cursor: 'c'.repeat(8_193) }),
        limitZeroRejected: !safeParseBody(listEp, { ...m, limit: 0 }),
        limitNegRejected: !safeParseBody(listEp, { ...m, limit: -1 }),
        limitFloatRejected: !safeParseBody(listEp, { ...m, limit: 1.2 }),
        limit1Ok: safeParseBody(listEp, { ...m, limit: 1 }),
        filters20Ok: safeParseBody(listEp, {
            ...m,
            filters: Array.from({ length: 20 }, () => ({ field: 'title', value: 'ok' })),
        }),
        filters21Rejected: !safeParseBody(listEp, {
            ...m,
            filters: Array.from({ length: 21 }, () => ({ field: 'title', value: 'ok' })),
        }),
        filtersBadOpRejected: !safeParseBody(listEp, {
            ...m,
            filters: [{ field: 'title', operator: 'contains', value: 'x' }],
        }),
        filtersAllOpsOk: allOps.every((operator) =>
            safeParseBody(listEp, {
                ...m,
                filters: [
                    operator === undefined ? { field: 'title', value: 'x' } : { field: 'title', operator, value: 'x' },
                ],
            }),
        ),
        filtersStringBoundsOk:
            safeParseBody(listEp, { ...m, filters: [{ field: 'title', value: 'x'.repeat(1_024) }] }) &&
            !safeParseBody(listEp, { ...m, filters: [{ field: 'title', value: 'x'.repeat(1_025) }] }),
        filtersNumberBoundsOk:
            safeParseBody(listEp, { ...m, filters: [{ field: 'title', value: 42 }] }) &&
            !safeParseBody(listEp, { ...m, filters: [{ field: 'title', value: Number.POSITIVE_INFINITY }] }) &&
            !safeParseBody(listEp, { ...m, filters: [{ field: 'title', value: Number.NaN }] }),
        filtersScalarsOk:
            safeParseBody(listEp, { ...m, filters: [{ field: 'title', value: true }] }) &&
            safeParseBody(listEp, { ...m, filters: [{ field: 'title', value: new Date(1000) }] }) &&
            safeParseBody(listEp, { ...m, filters: [{ field: 'title', value: null }] }),
        filtersStrArrBoundsOk:
            safeParseBody(listEp, {
                ...m,
                filters: [{ field: 'title', value: Array.from({ length: 100 }, () => 'a') }],
            }) &&
            !safeParseBody(listEp, {
                ...m,
                filters: [{ field: 'title', value: Array.from({ length: 101 }, () => 'a') }],
            }) &&
            !safeParseBody(listEp, { ...m, filters: [{ field: 'title', value: ['x'.repeat(1_025)] }] }),
        filtersNumArrBoundsOk:
            safeParseBody(listEp, {
                ...m,
                filters: [{ field: 'title', value: Array.from({ length: 100 }, () => 1) }],
            }) &&
            !safeParseBody(listEp, {
                ...m,
                filters: [{ field: 'title', value: Array.from({ length: 101 }, () => 1) }],
            }) &&
            !safeParseBody(listEp, { ...m, filters: [{ field: 'title', value: [Number.POSITIVE_INFINITY] }] }),
        filtersObjValueRejected: !safeParseBody(listEp, { ...m, filters: [{ field: 'title', value: { nested: 1 } }] }),
        filtersExtraKeyRejected: !safeParseBody(listEp, { ...m, filters: [{ field: 'title', value: 'x', extra: 1 }] }),
        orderByBoundsOk:
            safeParseBody(listEp, { ...m, orderBy: { field: 'id', direction: 'asc' } }) &&
            safeParseBody(listEp, { ...m, orderBy: { field: 'id', direction: 'desc' } }) &&
            !safeParseBody(listEp, { ...m, orderBy: { field: 'id', direction: 'up' } }) &&
            !safeParseBody(listEp, { ...m, orderBy: { field: 'id', direction: 'asc', extra: 1 } }),
        searchBoundsOk:
            !safeParseBody(listEp, { ...m, search: { field: 'title', term: '' } }) &&
            safeParseBody(listEp, { ...m, search: { field: 'title', term: 'a' } }) &&
            safeParseBody(listEp, { ...m, search: { field: 'title', term: 'a'.repeat(200) } }) &&
            !safeParseBody(listEp, { ...m, search: { field: 'title', term: 'a'.repeat(201) } }) &&
            !safeParseBody(listEp, { ...m, search: { field: 'title', term: 'a', extra: 1 } }),
        countBoundsOk:
            safeParseBody(listEp, { ...m, count: true }) &&
            safeParseBody(listEp, { ...m, count: false }) &&
            !safeParseBody(listEp, { ...m, count: 'yes' }),
    })

    const bulkUpd = { operation: 'update', ...m, id: '1', revision: 0, data: {} }
    const bulkTrans = { operation: 'transition', ...m, id: '1', revision: 0, state: 'open' }
    const bulkDel = { operation: 'delete', ...m, id: '1', revision: 0 }
    observe('bulkAndMaintainSchemaBounds', {
        bulkEmptyRejected: !safeParseBody(bulkEp, { items: [] }),
        bulk1Ok:
            safeParseBody(bulkEp, { items: [bulkUpd] }) &&
            safeParseBody(bulkEp, { items: [bulkTrans] }) &&
            safeParseBody(bulkEp, { items: [bulkDel] }),
        bulkMaxOk: safeParseBody(bulkEp, { items: [bulkUpd, bulkTrans, bulkDel] }),
        bulkOverMaxRejected: !safeParseBody(bulkEp, { items: [bulkUpd, bulkUpd, bulkTrans, bulkDel] }),
        bulkUnknownOpRejected: !safeParseBody(bulkEp, { items: [{ operation: 'create', ...m, data: {} }] }),
        bulkExtraKeyRejected:
            !safeParseBody(bulkEp, { items: [bulkUpd], extra: 1 }) &&
            !safeParseBody(bulkEp, { items: [{ ...bulkDel, extra: 1 }] }),
        maintainCreateUserBoundsOk:
            safeParseBody(maintainEp, { operation: 'create', model: 'bug_report_item', data: {} }) &&
            safeParseBody(maintainEp, { operation: 'create', model: 'bug_report_item', data: {}, userId: null }) &&
            safeParseBody(maintainEp, { operation: 'create', model: 'bug_report_item', data: {}, userId: 'u1' }) &&
            safeParseBody(maintainEp, {
                operation: 'create',
                model: 'bug_report_item',
                data: {},
                userId: 'u'.repeat(128),
            }) &&
            !safeParseBody(maintainEp, { operation: 'create', model: 'bug_report_item', data: {}, userId: '' }) &&
            !safeParseBody(maintainEp, {
                operation: 'create',
                model: 'bug_report_item',
                data: {},
                userId: 'u'.repeat(129),
            }),
        maintainCreateStateBoundsOk:
            safeParseBody(maintainEp, { operation: 'create', model: 'bug_report_item', data: {}, state: 'open' }) &&
            safeParseBody(maintainEp, {
                operation: 'create',
                model: 'bug_report_item',
                data: {},
                state: 's'.repeat(128),
            }) &&
            !safeParseBody(maintainEp, { operation: 'create', model: 'bug_report_item', data: {}, state: '' }) &&
            !safeParseBody(maintainEp, {
                operation: 'create',
                model: 'bug_report_item',
                data: {},
                state: 's'.repeat(129),
            }),
        maintainCreateIdemBoundsOk:
            safeParseBody(maintainEp, {
                operation: 'create',
                model: 'bug_report_item',
                data: {},
                idempotencyKey: 'k',
            }) &&
            !safeParseBody(maintainEp, {
                operation: 'create',
                model: 'bug_report_item',
                data: {},
                idempotencyKey: 123,
            }),
        maintainOpsUnionOk:
            safeParseBody(maintainEp, {
                operation: 'update',
                model: 'bug_report_item',
                id: '1',
                revision: 0,
                data: {},
            }) &&
            safeParseBody(maintainEp, {
                operation: 'transition',
                model: 'bug_report_item',
                id: '1',
                revision: 0,
                state: 'closed',
            }) &&
            safeParseBody(maintainEp, { operation: 'delete', model: 'bug_report_item', id: '1', revision: 0 }) &&
            !safeParseBody(maintainEp, { operation: 'read', model: 'bug_report_item', id: '1' }),
        maintainExtraRejected: !safeParseBody(maintainEp, {
            operation: 'create',
            model: 'bug_report_item',
            data: {},
            extra: 1,
        }),
    })
}

async function driveHttpMaintain404(mod: IndexModule, observe: Observe): Promise<void> {
    const plugin = safeFeedback(
        () =>
            mod.feedback({
                models: {
                    ticket: {
                        states: { open: { default: true } },
                        fields: { title: { type: 'string' } },
                    },
                },
            }),
        observe,
        'httpMaintainUnexposed',
    )
    if (!plugin) return
    const database = new DatabaseSync(':memory:')
    try {
        const res = await tryEndpoint(
            async () => {
                const auth = betterAuth({
                    database,
                    baseURL: 'http://localhost:3000',
                    secret: 'test-feedback-secret-at-least-thirty-two-characters',
                    advanced: { disableOriginCheck: false, disableCSRFCheck: false },
                    logger: { disabled: true },
                    plugins: [plugin],
                })
                await (await getMigrations(auth.options)).runMigrations()
                const maintainRes = await auth.handler(
                    new Request('http://localhost:3000/api/auth/feedback/maintain', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
                        body: JSON.stringify({ operation: 'create', model: 'ticket', data: { title: 'x' } }),
                    }),
                )
                const createRes = await auth.handler(
                    new Request('http://localhost:3000/api/auth/feedback/create', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
                        body: JSON.stringify({ model: 'ticket', data: { title: 'x' } }),
                    }),
                )
                return {
                    httpStatus: maintainRes.status,
                    apiMaintainExposed: typeof auth.api.maintainFeedback === 'function',
                    httpCreateWithValidOriginReachable: createRes.status === 400 || createRes.status === 403,
                }
            },
            observe,
            'httpMaintainUnexposed',
        )
        if (res) observe('httpMaintainUnexposed', res)
    } finally {
        database.close()
    }
}

oracleProperty({
    id: 'index/assembly-and-body-schemas',
    owns: ['packages/better-feedback/src/index.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'feedback() preserves all 14 re-exports, non-mutatingly merges defaults, conditionally registers submissionFields, wires generic and camel/kebab model-bound POST noStore routes, excludes maintainFeedback from HTTP and bound routes, and enforces strict Zod schemas.',
        authority: 'Spec §2, §5, and §7 Plugin Assembly, Schemas, and Server-Only Maintenance.',
        limits: 'Drives feedback() assembly, schema.safeParse, and auth.handler 404 verification in-memory.',
    },
    histories: {
        arbitrary: assemblyHistoryArb,
        runs: 40,
        fixedSeeds: SEEDS,
        states: assemblyScenarios,
        constructed: [
            {
                name: 'reexports-and-plugin',
                enters: ['reexports-and-plugin'],
                build: () => ({ scenario: 'reexports-and-plugin', mutateRequestExpose: false }),
            },
            {
                name: 'generic-schemas',
                enters: ['generic-schemas'],
                build: () => ({ scenario: 'generic-schemas', mutateRequestExpose: false }),
            },
            {
                name: 'bound-schemas',
                enters: ['bound-schemas'],
                build: () => ({ scenario: 'bound-schemas', mutateRequestExpose: false }),
            },
            {
                name: 'http-maintain-404',
                enters: ['http-maintain-404'],
                build: () => ({ scenario: 'http-maintain-404', mutateRequestExpose: false }),
            },
        ],
    },
    reached: (h) => [h.scenario],
    async driver(history, observe) {
        const mod = await loadIndex(observe)
        if (!mod) return
        switch (history.scenario) {
            case 'reexports-and-plugin':
                await driveReexportsAndPlugin(mod, observe)
                break
            case 'generic-schemas':
                driveSchemas(mod, false, observe)
                break
            case 'bound-schemas':
                driveSchemas(mod, true, observe)
                break
            case 'http-maintain-404':
                await driveHttpMaintain404(mod, observe)
                break
            default:
                throw new Error(`Unhandled scenario: ${String(history.scenario)}`)
        }
    },
    model: buildAssemblyModel,
    check: traceCheck('index/assembly-and-body-schemas'),
    calibrations: [
        {
            name: 'rejects failing to preserve re-exports identity',
            law: 'index/assembly-and-body-schemas',
            history: { constructed: 'reexports-and-plugin' },
            corrupt: (trace) => replaceAt(trace, 'reexportsIdentityMatch', () => false),
        },
        {
            name: 'rejects exposing maintainFeedback over HTTP',
            law: 'index/assembly-and-body-schemas',
            history: { constructed: 'http-maintain-404' },
            corrupt: (trace) =>
                replaceAt(trace, 'httpMaintainUnexposed', (v) =>
                    typeof v === 'object' && v !== null ? { ...v, httpStatus: 200 } : v,
                ),
        },
    ],
})

type EndpointOp =
    | 'respond-and-actor'
    | 'serial-propagation'
    | 'bulk-outcomes'
    | 'maintain-and-logger'
    | 'bound-dispatch'

const endpointOps: readonly EndpointOp[] = [
    'respond-and-actor',
    'serial-propagation',
    'bulk-outcomes',
    'maintain-and-logger',
    'bound-dispatch',
]

type SerialMode = 'no-advanced' | 'no-database' | 'no-gen-id' | 'uuid' | 'serial'
type PreExposeMode = 'none' | 'clean' | 'mixed-case'

interface RuntimeHistory {
    readonly op: EndpointOp
    readonly withRequest: boolean
    readonly preExpose: PreExposeMode
    readonly serialMode: SerialMode
    readonly authenticated: boolean
    readonly staleSessionCleared: boolean
}

const runtimeHistoryArb: Arbitrary<RuntimeHistory> = fc.record({
    op: fc.constantFrom<EndpointOp>(...endpointOps),
    withRequest: fc.boolean(),
    preExpose: fc.constantFrom<PreExposeMode>('none', 'clean', 'mixed-case'),
    serialMode: fc.constantFrom<SerialMode>('no-advanced', 'no-database', 'no-gen-id', 'uuid', 'serial'),
    authenticated: fc.boolean(),
    staleSessionCleared: fc.boolean(),
})

function expectedExposedHeader(h: RuntimeHistory): string | null {
    if (!h.withRequest) {
        if (h.preExpose === 'none') return null
        if (h.preExpose === 'clean') return 'x-existing'
        return 'X-Custom, X-Better-Feedback-Date-Paths, x-other'
    }
    if (h.preExpose === 'none') return feedbackDateHeader
    if (h.preExpose === 'clean') return `x-existing, ${feedbackDateHeader}`
    return 'X-Custom, X-Better-Feedback-Date-Paths, x-other'
}

function buildRuntimeModel(h: RuntimeHistory): Entry[] {
    const actorAuthed = h.authenticated && !h.staleSessionCleared
    switch (h.op) {
        case 'respond-and-actor':
            return [
                [
                    'httpEndpointsActorAndRespond',
                    {
                        actorUserId: actorAuthed ? 'u1' : null,
                        callerHeaderForwarded: true,
                        headersCloned: true,
                        createManagedFalseRejected: false,
                        createStatus: actorAuthed ? 200 : 403,
                        createExposed: actorAuthed ? expectedExposedHeader(h) : null,
                        createRawDateInstance: actorAuthed,
                        readStatus: actorAuthed ? 200 : 404,
                        readExposed: actorAuthed ? expectedExposedHeader(h) : null,
                        readRawDateInstance: actorAuthed,
                        listStatus: actorAuthed ? 200 : 403,
                        listExposed: actorAuthed ? expectedExposedHeader(h) : null,
                        listRawDateInstance: actorAuthed,
                        updateStatus: actorAuthed ? 200 : 404,
                        updateExposed: actorAuthed ? expectedExposedHeader(h) : null,
                        updateRawDateInstance: actorAuthed,
                        transitionStatus: actorAuthed ? 200 : 404,
                        transitionExposed: actorAuthed ? expectedExposedHeader(h) : null,
                        transitionRawDateInstance: actorAuthed,
                        deleteStatus: actorAuthed ? 200 : 404,
                        deleteExposed: actorAuthed ? expectedExposedHeader(h) : null,
                        deleteHasDateHeader: actorAuthed && h.withRequest,
                        bulkStatus: 200,
                        bulkItemStatus: actorAuthed ? 'success' : 'failed',
                        bulkExposed: expectedExposedHeader(h),
                        bulkHasDateHeader: h.withRequest,
                    },
                ],
            ]

        case 'serial-propagation':
            return [
                [
                    'serialTieBreakPropagated',
                    {
                        ids: h.serialMode === 'serial' ? ['2', '10'] : ['10', '2'],
                        hasDateHeader: h.withRequest,
                    },
                ],
            ]

        case 'bulk-outcomes':
            return [
                [
                    'bulkSequentialAndErrorShaping',
                    {
                        seqStatuses: ['success', 'success', 'success'],
                        seqRev1: 1,
                        seqState2: 'closed',
                        seqDeleted3: true,
                        mixedStatuses: ['failed', 'failed', 'failed', 'failed'],
                        mixedIds: ['b_fail_explicit', 'b_fail_empty_body', 'b_fail_undef_body', 'b_fail_non_api'],
                        apiErrExplicit: { code: 'CUSTOM_DENY', message: 'Denied by policy' },
                        apiErrEmptyBody: { code: 'FEEDBACK_FAILED', message: 'Feedback operation failed' },
                        apiErrUndefinedBody: { code: 'FEEDBACK_FAILED', message: 'Feedback operation failed' },
                        nonApiErrFallback: { code: 'FEEDBACK_FAILED', message: 'Feedback operation failed' },
                        hasDateHeader: h.withRequest,
                    },
                ],
            ]

        case 'maintain-and-logger':
            return [
                [
                    'maintainServerOnlyAndLoggers',
                    {
                        maintainCreateUser: 'u_maintained',
                        maintainCreateState: 'closed',
                        maintainUpdateTitle: 'up_mg',
                        maintainTransState: 'open',
                        maintainDeleteOk: true,
                        callerSessionForcedNull: true,
                        callerHeadersCleared: true,
                        allOperationsLogged: 11,
                    },
                ],
            ]

        case 'bound-dispatch':
            return [
                [
                    'boundEndpointsInjectModelAndRespond',
                    {
                        createOk: true,
                        readOk: true,
                        listOk: true,
                        updateRev: 1,
                        transitionState: 'closed',
                        bulkSuccessCount: 1,
                        deleteOk: true,
                        allExposedHeadersMatch: true,
                        allDateHeadersMatch: true,
                        allDateInstances: true,
                    },
                ],
            ]

        default:
            throw new Error(`Unhandled runtime op: ${String(h.op)}`)
    }
}

function makeEndpointContext(
    adapter: DBAdapter,
    h: RuntimeHistory,
    logger: ReturnType<typeof createTestLogger>,
    opts: { forceSession?: ReturnType<typeof makeSession> | null; forceStateless?: boolean } = {},
) {
    const sess = opts.forceSession !== undefined ? opts.forceSession : h.authenticated ? makeSession('u1') : null
    const stateful = !opts.forceStateless && h.staleSessionCleared
    const options =
        h.serialMode === 'no-advanced'
            ? stateful
                ? { database: {} }
                : {}
            : h.serialMode === 'no-database'
              ? { advanced: {}, ...(stateful ? { database: {} } : {}) }
              : h.serialMode === 'no-gen-id'
                ? { advanced: { database: {} }, ...(stateful ? { database: {} } : {}) }
                : {
                      advanced: { database: { generateId: h.serialMode } },
                      ...(stateful ? { database: {} } : {}),
                  }
    return {
        adapter,
        logger,
        session: sess,
        options,
    }
}

function attachPreExpose(
    eps: Record<string, DirectEndpointFn | undefined>,
    keys: readonly string[],
    mode: PreExposeMode,
) {
    if (mode === 'none') return
    const headerVal = mode === 'clean' ? 'x-existing' : 'X-Custom, X-Better-Feedback-Date-Paths, x-other'
    for (const key of keys) {
        const ep = eps[key]
        if (!ep?.options) continue
        const seedMw = createAuthMiddleware(async (c) => {
            c.setHeader('access-control-expose-headers', headerVal)
        })
        ep.options.use = [seedMw, ...(ep.options.use ?? [])]
    }
}

function makeRequestArgs(withRequest: boolean, reqHeaders: Headers, path: string) {
    return {
        ...(withRequest ? { request: new Request(`http://localhost:3000/api/auth${path}`) } : {}),
        headers: reqHeaders,
        returnHeaders: true,
    }
}

function makeRuntimeModels(): FeedbackModels {
    return {
        bug_report_item: {
            states: { open: { default: true }, closed: {} },
            fields: { title: { type: 'string' }, due: { type: 'date', required: false } },
            list: { orderBy: ['createdAt'] },
            access: {
                create: (ctx) => requireAuth(ctx),
                read: (ctx) => requireAuth(ctx),
                list: (ctx) => (requireAuth(ctx) ? { where: [] } : false),
                update: (ctx) => requireAuth(ctx),
                transition: (ctx) => requireAuth(ctx),
                delete: (ctx) => requireAuth(ctx),
            },
        },
    }
}

async function callWithHeaders(ep: DirectEndpointFn | undefined, args: Record<string, unknown>) {
    if (!ep) throw new Error('Missing endpoint')
    return (await ep(args)) as { headers: Headers; response: Record<string, unknown> }
}

async function driveRespondAndActor(mod: IndexModule, h: RuntimeHistory, observe: Observe): Promise<void> {
    const db = createMemoryDb()
    let seenUser: string | null = null
    let seenCallerHeader = false
    let seenHeadersNotIdentical = false
    const reqHeaders = new Headers({ 'x-caller-h': 'orig' })
    const logger = createTestLogger()

    const plugin = safeFeedback(
        () =>
            mod.feedback({
                models: {
                    bug_report_item: {
                        ...makeRuntimeModels().bug_report_item!,
                        idempotency: { anonymousScope: () => 'anon-scope' },
                        access: {
                            create: (ctx) => {
                                seenUser = ctx.session?.user.id ?? null
                                seenCallerHeader = ctx.headers.get('x-caller-h') === 'orig'
                                ctx.headers.set('x-leak', '1')
                                seenHeadersNotIdentical = !reqHeaders.has('x-leak')
                                return ctx.session !== null
                            },
                            read: (ctx) => ctx.session !== null,
                            list: (ctx) => (ctx.session !== null ? { where: [] } : false),
                            update: (ctx) => ctx.session !== null,
                            transition: (ctx) => ctx.session !== null,
                            delete: (ctx) => ctx.session !== null,
                        },
                    },
                },
            }),
        observe,
        'httpEndpointsActorAndRespond',
    )
    if (!plugin) return
    const eps = (plugin.endpoints ?? {}) as unknown as Record<string, DirectEndpointFn | undefined>
    attachPreExpose(
        eps,
        [
            'createFeedback',
            'readFeedback',
            'listFeedback',
            'updateFeedback',
            'transitionFeedback',
            'deleteFeedback',
            'bulkFeedback',
        ],
        h.preExpose,
    )
    const context = makeEndpointContext(db.adapter, h, logger)
    const due = new Date(1_700_000_000_000)

    db.seedRow('feedback_bug_report_item', {
        id: 'seed_1',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'seeded',
        due,
    })

    const createRes = await settledEndpoint(() =>
        callWithHeaders(eps.createFeedback, {
            ...makeRequestArgs(h.withRequest, reqHeaders, '/feedback/create'),
            body: { model: 'bug_report_item', idempotencyKey: VALID_KEY_1, data: { title: 't1', due } },
            context,
        }),
    )
    const readRes = await settledEndpoint(() =>
        callWithHeaders(eps.readFeedback, {
            ...makeRequestArgs(h.withRequest, reqHeaders, '/feedback/read'),
            body: { model: 'bug_report_item', id: 'seed_1' },
            context,
        }),
    )
    const listRes = await settledEndpoint(() =>
        callWithHeaders(eps.listFeedback, {
            ...makeRequestArgs(h.withRequest, reqHeaders, '/feedback/list'),
            body: { model: 'bug_report_item' },
            context,
        }),
    )
    const updRes = await settledEndpoint(() =>
        callWithHeaders(eps.updateFeedback, {
            ...makeRequestArgs(h.withRequest, reqHeaders, '/feedback/update'),
            body: { model: 'bug_report_item', id: 'seed_1', revision: 0, data: { title: 't2', due } },
            context,
        }),
    )
    const transRes = await settledEndpoint(() =>
        callWithHeaders(eps.transitionFeedback, {
            ...makeRequestArgs(h.withRequest, reqHeaders, '/feedback/transition'),
            body: { model: 'bug_report_item', id: 'seed_1', revision: 1, state: 'closed' },
            context,
        }),
    )
    const delRes = await settledEndpoint(() =>
        callWithHeaders(eps.deleteFeedback, {
            ...makeRequestArgs(h.withRequest, reqHeaders, '/feedback/delete'),
            body: { model: 'bug_report_item', id: 'seed_1', revision: 2 },
            context,
        }),
    )
    db.seedRow('feedback_bug_report_item', {
        id: 'seed_2',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'seeded2',
        due,
    })
    const bulkRes = await settledEndpoint(() =>
        callWithHeaders(eps.bulkFeedback, {
            ...makeRequestArgs(h.withRequest, reqHeaders, '/feedback/bulk'),
            body: {
                items: [
                    {
                        operation: 'update',
                        model: 'bug_report_item',
                        id: 'seed_2',
                        revision: 0,
                        data: { title: 'b2', due },
                    },
                ],
            },
            context,
        }),
    )

    const cOut = unwrapCall(createRes)
    const rOut = unwrapCall(readRes)
    const lOut = unwrapCall(listRes)
    const uOut = unwrapCall(updRes)
    const tOut = unwrapCall(transRes)
    const dOut = unwrapCall(delRes)
    const bOut = unwrapCall(bulkRes)

    observe('httpEndpointsActorAndRespond', {
        actorUserId: seenUser,
        callerHeaderForwarded: seenCallerHeader,
        headersCloned: seenHeadersNotIdentical && !reqHeaders.has('x-leak'),
        createManagedFalseRejected: false,
        createStatus: statusOf(createRes),
        createExposed: cOut?.headers.get('access-control-expose-headers') ?? null,
        createRawDateInstance: Boolean(cOut && rawDateIn((cOut.response as { record?: unknown }).record)),
        readStatus: statusOf(readRes),
        readExposed: rOut?.headers.get('access-control-expose-headers') ?? null,
        readRawDateInstance: Boolean(rOut && rawDateIn((rOut.response as { record?: unknown }).record)),
        listStatus: statusOf(listRes),
        listExposed: lOut?.headers.get('access-control-expose-headers') ?? null,
        listRawDateInstance: Boolean(
            lOut &&
            Array.isArray((lOut.response as { records?: unknown[] }).records) &&
            rawDateIn((lOut.response as { records: unknown[] }).records[0]),
        ),
        updateStatus: statusOf(updRes),
        updateExposed: uOut?.headers.get('access-control-expose-headers') ?? null,
        updateRawDateInstance: Boolean(uOut && rawDateIn((uOut.response as { record?: unknown }).record)),
        transitionStatus: statusOf(transRes),
        transitionExposed: tOut?.headers.get('access-control-expose-headers') ?? null,
        transitionRawDateInstance: Boolean(tOut && rawDateIn((tOut.response as { record?: unknown }).record)),
        deleteStatus: statusOf(delRes),
        deleteExposed: dOut?.headers.get('access-control-expose-headers') ?? null,
        deleteHasDateHeader: Boolean(dOut?.headers.has(feedbackDateHeader)),
        bulkStatus: statusOf(bulkRes),
        bulkItemStatus: (bOut?.response as { results?: { status?: string }[] } | undefined)?.results?.[0]?.status,
        bulkExposed: bOut?.headers.get('access-control-expose-headers') ?? null,
        bulkHasDateHeader: Boolean(bOut?.headers.has(feedbackDateHeader)),
    })
}

async function driveSerialPropagation(mod: IndexModule, h: RuntimeHistory, observe: Observe): Promise<void> {
    const db = createMemoryDb({ serialIds: false })
    db.seedRow('feedback_bug_report_item', {
        id: '10',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'ten',
    })
    db.seedRow('feedback_bug_report_item', {
        id: '2',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'two',
    })
    const plugin = safeFeedback(
        () => mod.feedback({ models: makeRuntimeModels() }),
        observe,
        'serialTieBreakPropagated',
    )
    if (!plugin) return
    const eps = (plugin.endpoints ?? {}) as unknown as Record<string, DirectEndpointFn | undefined>
    const context = makeEndpointContext(db.adapter, h, createTestLogger(), {
        forceSession: makeSession('u1'),
        forceStateless: true,
    })
    const raw = await tryEndpoint(
        () =>
            callWithHeaders(eps.listFeedback, {
                ...makeRequestArgs(h.withRequest, new Headers(), '/feedback/list'),
                body: { model: 'bug_report_item', orderBy: { field: 'createdAt', direction: 'asc' } },
                context,
            }),
        observe,
        'serialTieBreakPropagated',
    )
    if (!raw) return
    const recs = (raw.response as { records?: { id: string }[] } | undefined)?.records
    observe('serialTieBreakPropagated', {
        ids: recs?.map((r) => r.id) ?? [],
        hasDateHeader: raw.headers.has(feedbackDateHeader),
    })
}

async function driveBulkOutcomes(mod: IndexModule, h: RuntimeHistory, observe: Observe): Promise<void> {
    const db = createMemoryDb()
    db.seedRow('feedback_bug_report_item', {
        id: 'b_seq',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'v1',
        due: new Date(2000),
    })
    db.seedRow('feedback_bug_report_item', {
        id: 'b_fail_explicit',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'ex',
    })
    db.seedRow('feedback_bug_report_item', {
        id: 'b_fail_empty_body',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'eb',
    })
    db.seedRow('feedback_bug_report_item', {
        id: 'b_fail_undef_body',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'ub',
    })
    db.seedRow('feedback_bug_report_item', {
        id: 'b_fail_non_api',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'na',
    })

    const plugin = safeFeedback(
        () =>
            mod.feedback({
                models: {
                    bug_report_item: {
                        states: { open: { default: true }, closed: {} },
                        fields: { title: { type: 'string' }, due: { type: 'date', required: false } },
                        access: {
                            update: (ctx) => {
                                if (ctx.record?.id === 'b_fail_explicit') {
                                    throw new APIError('FORBIDDEN', {
                                        code: 'CUSTOM_DENY',
                                        message: 'Denied by policy',
                                    })
                                }
                                if (ctx.record?.id === 'b_fail_empty_body') {
                                    throw new APIError('BAD_REQUEST', {})
                                }
                                if (ctx.record?.id === 'b_fail_undef_body') {
                                    const err = new APIError('BAD_REQUEST', {})
                                    Object.defineProperty(err, 'body', { value: undefined, configurable: true })
                                    throw err
                                }
                                return true
                            },
                            transition: () => true,
                            delete: () => true,
                        },
                    },
                },
            }),
        observe,
        'bulkSequentialAndErrorShaping',
    )
    if (!plugin) return
    const eps = (plugin.endpoints ?? {}) as unknown as Record<string, DirectEndpointFn | undefined>
    const seqCtx = makeEndpointContext(db.adapter, h, createTestLogger(), {
        forceSession: makeSession('u1'),
        forceStateless: true,
    })
    const seqRaw = (await tryEndpoint(
        () =>
            callWithHeaders(eps.bulkFeedback, {
                ...makeRequestArgs(h.withRequest, new Headers(), '/feedback/bulk'),
                body: {
                    items: [
                        {
                            operation: 'update',
                            model: 'bug_report_item',
                            id: 'b_seq',
                            revision: 0,
                            data: { title: 'v2' },
                        },
                        {
                            operation: 'transition',
                            model: 'bug_report_item',
                            id: 'b_seq',
                            revision: 1,
                            state: 'closed',
                        },
                        { operation: 'delete', model: 'bug_report_item', id: 'b_seq', revision: 2 },
                    ],
                },
                context: seqCtx,
            }),
        observe,
        'bulkSequentialAndErrorShaping',
    )) as
        | { headers: Headers; response: { results: { status: string; result?: Record<string, unknown> }[] } }
        | undefined

    const failAdapter: DBAdapter = {
        ...db.adapter,
        incrementOne: async <T>(params: Parameters<DBAdapter['incrementOne']>[0]) => {
            if (params.where.some((w) => w.field === 'id' && w.value === 'b_fail_non_api')) {
                throw new Error('raw adapter failure')
            }
            return db.adapter.incrementOne<T>(params)
        },
    }
    const mixCtx = makeEndpointContext(failAdapter, h, createTestLogger(), {
        forceSession: makeSession('u1'),
        forceStateless: true,
    })
    const mixRaw = (await tryEndpoint(
        () =>
            callWithHeaders(eps.bulkFeedback, {
                ...makeRequestArgs(h.withRequest, new Headers(), '/feedback/bulk'),
                body: {
                    items: [
                        {
                            operation: 'update',
                            model: 'bug_report_item',
                            id: 'b_fail_explicit',
                            revision: 0,
                            data: { title: 'x' },
                        },
                        {
                            operation: 'update',
                            model: 'bug_report_item',
                            id: 'b_fail_empty_body',
                            revision: 0,
                            data: { title: 'x' },
                        },
                        {
                            operation: 'update',
                            model: 'bug_report_item',
                            id: 'b_fail_undef_body',
                            revision: 0,
                            data: { title: 'x' },
                        },
                        {
                            operation: 'update',
                            model: 'bug_report_item',
                            id: 'b_fail_non_api',
                            revision: 0,
                            data: { title: 'x' },
                        },
                    ],
                },
                context: mixCtx,
            }),
        observe,
        'bulkSequentialAndErrorShaping',
    )) as { headers: Headers; response: { results: { status: string; error?: Record<string, unknown> }[] } } | undefined
    if (!seqRaw || !mixRaw) return

    observe('bulkSequentialAndErrorShaping', {
        seqStatuses: seqRaw.response.results?.map((r) => r.status),
        seqRev1: seqRaw.response.results?.[0]?.result?.revision,
        seqState2: (seqRaw.response.results?.[1]?.result?.record as { state?: string } | undefined)?.state,
        seqDeleted3: seqRaw.response.results?.[2]?.result?.deleted,
        mixedStatuses: mixRaw.response.results?.map((r) => r.status),
        mixedIds: mixRaw.response.results?.map((r) => (r as { id?: string }).id),
        apiErrExplicit: mixRaw.response.results?.[0]?.error,
        apiErrEmptyBody: mixRaw.response.results?.[1]?.error,
        apiErrUndefinedBody: mixRaw.response.results?.[2]?.error,
        nonApiErrFallback: mixRaw.response.results?.[3]?.error,
        hasDateHeader: seqRaw.headers.has(feedbackDateHeader),
    })
}

async function driveMaintainAndLoggers(mod: IndexModule, h: RuntimeHistory, observe: Observe): Promise<void> {
    const db = createMemoryDb()
    let callerSessionNullOnBefore = true
    let callerHeadersEmptyOnBefore = true
    const checkCallerHeaders = (ctx: { session: unknown; headers: Headers }) => {
        if (ctx.session !== null) callerSessionNullOnBefore = false
        if (ctx.headers.has('x-should-strip')) callerHeadersEmptyOnBefore = false
    }
    const logger = createTestLogger()
    const plugin = safeFeedback(
        () =>
            mod.feedback({
                models: {
                    bug_report_item: {
                        states: { open: { default: true }, closed: {} },
                        fields: { title: { type: 'string' } },
                        access: {
                            create: () => false,
                            read: () => false,
                            list: () => false,
                            update: () => false,
                            transition: () => false,
                            delete: () => false,
                        },
                        hooks: {
                            create: { before: checkCallerHeaders, after: failingAfter },
                            read: { after: failingAfter },
                            list: { after: failingAfter },
                            update: { before: checkCallerHeaders, after: failingAfter },
                            transition: { after: failingAfter },
                            delete: { after: failingAfter },
                        },
                    },
                },
            }),
        observe,
        'maintainServerOnlyAndLoggers',
    )
    if (!plugin) return
    const eps = (plugin.endpoints ?? {}) as unknown as Record<string, DirectEndpointFn | undefined>
    const callerHeaders = new Headers({ 'x-should-strip': 'yes' })
    const maintainCtx = makeEndpointContext(db.adapter, h, logger, {
        forceSession: makeSession('u_caller'),
        forceStateless: true,
    })
    const mCreate = (await tryEndpoint(
        () =>
            eps.maintainFeedback!({
                headers: callerHeaders,
                body: {
                    operation: 'create',
                    model: 'bug_report_item',
                    userId: 'u_maintained',
                    state: 'closed',
                    idempotencyKey: VALID_KEY_1,
                    data: { title: 'mg1' },
                },
                context: maintainCtx,
            }),
        observe,
        'maintainServerOnlyAndLoggers',
    )) as { id: string; record?: { userId?: string | null; state?: string } } | undefined
    if (!mCreate) return
    const mUpd = (await tryEndpoint(
        () =>
            eps.maintainFeedback!({
                headers: callerHeaders,
                body: {
                    operation: 'update',
                    model: 'bug_report_item',
                    id: mCreate.id,
                    revision: 0,
                    data: { title: 'up_mg' },
                },
                context: maintainCtx,
            }),
        observe,
        'maintainServerOnlyAndLoggers',
    )) as { record?: { title?: string } } | undefined
    const mTrans = (await tryEndpoint(
        () =>
            eps.maintainFeedback!({
                headers: callerHeaders,
                body: { operation: 'transition', model: 'bug_report_item', id: mCreate.id, revision: 1, state: 'open' },
                context: maintainCtx,
            }),
        observe,
        'maintainServerOnlyAndLoggers',
    )) as { record?: { state?: string } } | undefined
    const mDel = (await tryEndpoint(
        () =>
            eps.maintainFeedback!({
                headers: callerHeaders,
                body: { operation: 'delete', model: 'bug_report_item', id: mCreate.id, revision: 2 },
                context: maintainCtx,
            }),
        observe,
        'maintainServerOnlyAndLoggers',
    )) as { deleted?: boolean } | undefined
    if (!mUpd || !mTrans || !mDel) return

    const loggerPlugin = safeFeedback(
        () =>
            mod.feedback({
                models: {
                    bug_report_item: {
                        states: { open: { default: true }, closed: {} },
                        fields: { title: { type: 'string' } },
                        access: {
                            create: () => true,
                            read: () => true,
                            list: () => ({ where: [] }),
                            update: () => true,
                            transition: () => true,
                            delete: () => true,
                        },
                        hooks: {
                            create: { after: failingAfter },
                            read: { after: failingAfter },
                            list: { after: failingAfter },
                            update: { after: failingAfter },
                            transition: { after: failingAfter },
                            delete: { after: failingAfter },
                        },
                    },
                },
            }),
        observe,
        'maintainServerOnlyAndLoggers',
    )
    if (!loggerPlugin) return
    const lEps = (loggerPlugin.endpoints ?? {}) as unknown as Record<string, DirectEndpointFn | undefined>
    const lCtx = makeEndpointContext(db.adapter, h, logger, {
        forceSession: makeSession('u1'),
        forceStateless: true,
    })
    const cRes = (await tryEndpoint(
        () =>
            lEps.createFeedback!({
                body: { model: 'bug_report_item', idempotencyKey: VALID_KEY_2, data: { title: 'l1' } },
                context: lCtx,
            }),
        observe,
        'maintainServerOnlyAndLoggers',
    )) as { id: string } | undefined
    if (!cRes) return
    await tryEndpoint(
        () => lEps.readFeedback!({ body: { model: 'bug_report_item', id: cRes.id }, context: lCtx }),
        observe,
        'maintainServerOnlyAndLoggers',
    )
    await tryEndpoint(
        () => lEps.listFeedback!({ body: { model: 'bug_report_item' }, context: lCtx }),
        observe,
        'maintainServerOnlyAndLoggers',
    )
    await tryEndpoint(
        () =>
            lEps.updateFeedback!({
                body: { model: 'bug_report_item', id: cRes.id, revision: 0, data: { title: 'l2' } },
                context: lCtx,
            }),
        observe,
        'maintainServerOnlyAndLoggers',
    )
    await tryEndpoint(
        () =>
            lEps.transitionFeedback!({
                body: { model: 'bug_report_item', id: cRes.id, revision: 1, state: 'closed' },
                context: lCtx,
            }),
        observe,
        'maintainServerOnlyAndLoggers',
    )
    await tryEndpoint(
        () =>
            lEps.bulkFeedback!({
                body: {
                    items: [
                        {
                            operation: 'update',
                            model: 'bug_report_item',
                            id: cRes.id,
                            revision: 2,
                            data: { title: 'l3' },
                        },
                    ],
                },
                context: lCtx,
            }),
        observe,
        'maintainServerOnlyAndLoggers',
    )
    await tryEndpoint(
        () => lEps.deleteFeedback!({ body: { model: 'bug_report_item', id: cRes.id, revision: 3 }, context: lCtx }),
        observe,
        'maintainServerOnlyAndLoggers',
    )

    observe('maintainServerOnlyAndLoggers', {
        maintainCreateUser: mCreate.record?.userId,
        maintainCreateState: mCreate.record?.state,
        maintainUpdateTitle: mUpd.record?.title,
        maintainTransState: mTrans.record?.state,
        maintainDeleteOk: mDel.deleted,
        callerSessionForcedNull: callerSessionNullOnBefore,
        callerHeadersCleared: callerHeadersEmptyOnBefore,
        // 4 logs from maintain + 7 from create/read/list/update/transition/bulk(update)/delete = 11
        allOperationsLogged: logger.entries.length,
    })
}

async function driveBoundDispatch(mod: IndexModule, h: RuntimeHistory, observe: Observe): Promise<void> {
    const db = createMemoryDb()
    const due = new Date(1_700_000_000_000)
    const plugin = safeFeedback(
        () =>
            mod.feedback({
                models: {
                    bug_report_item: {
                        states: { open: { default: true }, closed: {} },
                        fields: { title: { type: 'string' }, due: { type: 'date', required: false } },
                        access: {
                            create: () => true,
                            read: () => true,
                            list: () => ({ where: [] }),
                            update: () => true,
                            transition: () => true,
                            delete: () => true,
                        },
                    },
                },
            }),
        observe,
        'boundEndpointsInjectModelAndRespond',
    )
    if (!plugin) return
    const eps = (plugin.endpoints ?? {}) as unknown as Record<string, DirectEndpointFn | undefined>
    attachPreExpose(
        eps,
        [
            'bugReportItemCreateFeedback',
            'bugReportItemReadFeedback',
            'bugReportItemListFeedback',
            'bugReportItemUpdateFeedback',
            'bugReportItemTransitionFeedback',
            'bugReportItemDeleteFeedback',
            'bugReportItemBulkFeedback',
        ],
        h.preExpose,
    )
    const ctx = makeEndpointContext(db.adapter, h, createTestLogger(), {
        forceSession: makeSession('u1'),
        forceStateless: true,
    })
    const hdrs = new Headers()

    const c = (await tryEndpoint(
        () =>
            callWithHeaders(eps.bugReportItemCreateFeedback, {
                ...makeRequestArgs(h.withRequest, hdrs, '/feedback/bug-report-item/create'),
                body: { idempotencyKey: VALID_KEY_3, data: { title: 'bnd', due } },
                context: ctx,
            }),
        observe,
        'boundEndpointsInjectModelAndRespond',
    )) as { headers: Headers; response: { id: string; model: string; record?: { due?: unknown } } } | undefined
    if (!c?.response) {
        observe('boundEndpointsInjectModelAndRespond', { createResponseMissing: true })
        return
    }
    const r = (await tryEndpoint(
        () =>
            callWithHeaders(eps.bugReportItemReadFeedback, {
                ...makeRequestArgs(h.withRequest, hdrs, '/feedback/bug-report-item/read'),
                body: { id: c.response.id },
                context: ctx,
            }),
        observe,
        'boundEndpointsInjectModelAndRespond',
    )) as { headers: Headers; response: { model: string; record?: { id?: string; due?: unknown } } } | undefined
    const l = (await tryEndpoint(
        () =>
            callWithHeaders(eps.bugReportItemListFeedback, {
                ...makeRequestArgs(h.withRequest, hdrs, '/feedback/bug-report-item/list'),
                body: {},
                context: ctx,
            }),
        observe,
        'boundEndpointsInjectModelAndRespond',
    )) as { headers: Headers; response: { records: { due?: unknown }[] } } | undefined
    const u = (await tryEndpoint(
        () =>
            callWithHeaders(eps.bugReportItemUpdateFeedback, {
                ...makeRequestArgs(h.withRequest, hdrs, '/feedback/bug-report-item/update'),
                body: { id: c.response.id, revision: 0, data: { title: 'bnd2', due } },
                context: ctx,
            }),
        observe,
        'boundEndpointsInjectModelAndRespond',
    )) as { headers: Headers; response: { revision: number; record?: { due?: unknown } } } | undefined
    const t = await tryEndpoint(
        () =>
            callWithHeaders(eps.bugReportItemTransitionFeedback, {
                ...makeRequestArgs(h.withRequest, hdrs, '/feedback/bug-report-item/transition'),
                body: { id: c.response.id, revision: 1, state: 'closed' },
                context: ctx,
            }),
        observe,
        'boundEndpointsInjectModelAndRespond',
    )
    const b = (await tryEndpoint(
        () =>
            callWithHeaders(eps.bugReportItemBulkFeedback, {
                ...makeRequestArgs(h.withRequest, hdrs, '/feedback/bug-report-item/bulk'),
                body: {
                    items: [{ operation: 'update', id: c.response.id, revision: 2, data: { title: 'bnd3', due } }],
                },
                context: ctx,
            }),
        observe,
        'boundEndpointsInjectModelAndRespond',
    )) as { headers: Headers; response: { results: { status: string }[] } } | undefined
    const d = (await tryEndpoint(
        () =>
            callWithHeaders(eps.bugReportItemDeleteFeedback, {
                ...makeRequestArgs(h.withRequest, hdrs, '/feedback/bug-report-item/delete'),
                body: { id: c.response.id, revision: 3 },
                context: ctx,
            }),
        observe,
        'boundEndpointsInjectModelAndRespond',
    )) as { headers: Headers; response: { deleted: boolean } } | undefined
    if (!r || !l || !u || !t || !b || !d) return

    const tResp = t.response as { record?: { state?: string; due?: unknown } } | undefined
    const expected = expectedExposedHeader(h)
    observe('boundEndpointsInjectModelAndRespond', {
        createOk: c.response?.model === 'bug_report_item',
        readOk: r.response?.model === 'bug_report_item' && r.response?.record?.id === c.response.id,
        listOk: l.response?.records?.length === 1,
        updateRev: u.response?.revision,
        transitionState: tResp?.record?.state,
        bulkSuccessCount: b.response?.results?.filter((item) => item.status === 'success').length,
        deleteOk: d.response?.deleted,
        allExposedHeadersMatch:
            (c.headers.get('access-control-expose-headers') ?? null) === expected &&
            (r.headers.get('access-control-expose-headers') ?? null) === expected &&
            (l.headers.get('access-control-expose-headers') ?? null) === expected &&
            (u.headers.get('access-control-expose-headers') ?? null) === expected &&
            (t.headers.get('access-control-expose-headers') ?? null) === expected &&
            (b.headers.get('access-control-expose-headers') ?? null) === expected &&
            (d.headers.get('access-control-expose-headers') ?? null) === expected,
        allDateHeadersMatch:
            c.headers.has(feedbackDateHeader) === h.withRequest &&
            r.headers.has(feedbackDateHeader) === h.withRequest &&
            l.headers.has(feedbackDateHeader) === h.withRequest &&
            u.headers.has(feedbackDateHeader) === h.withRequest &&
            t.headers.has(feedbackDateHeader) === h.withRequest &&
            b.headers.has(feedbackDateHeader) === h.withRequest &&
            d.headers.has(feedbackDateHeader) === h.withRequest,
        allDateInstances:
            c.response?.record?.due instanceof Date &&
            r.response?.record?.due instanceof Date &&
            l.response?.records?.[0]?.due instanceof Date &&
            u.response?.record?.due instanceof Date &&
            tResp?.record?.due instanceof Date,
    })
}

oracleProperty({
    id: 'index/endpoints-respond-dispatch-and-bulk-maintain',
    owns: ['packages/better-feedback/src/index.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'Generic and model-bound HTTP endpoints resolve authoritative sessions, clone headers, apply respond() Date/CORS headers iff ctx.request is set, propagate serial mode, execute bulk sequentially with structured fallbacks, and isolate maintainFeedback as managed/server-only.',
        authority: 'Spec §3–§7 Endpoint Execution, Wire Response, Bulk Error Handling, and Maintain.',
        limits: 'Calls plugin.endpoints directly over in-memory DB adapter.',
    },
    histories: {
        arbitrary: runtimeHistoryArb,
        runs: 80,
        fixedSeeds: SEEDS,
        states: endpointOps,
        constructed: [
            {
                name: 'respond-and-actor',
                enters: ['respond-and-actor'],
                build: () => ({
                    op: 'respond-and-actor',
                    withRequest: true,
                    preExpose: 'mixed-case',
                    serialMode: 'uuid',
                    authenticated: true,
                    staleSessionCleared: false,
                }),
            },
            {
                name: 'serial-propagation',
                enters: ['serial-propagation'],
                build: () => ({
                    op: 'serial-propagation',
                    withRequest: false,
                    preExpose: 'none',
                    serialMode: 'serial',
                    authenticated: true,
                    staleSessionCleared: false,
                }),
            },
            {
                name: 'bulk-outcomes',
                enters: ['bulk-outcomes'],
                build: () => ({
                    op: 'bulk-outcomes',
                    withRequest: true,
                    preExpose: 'clean',
                    serialMode: 'uuid',
                    authenticated: true,
                    staleSessionCleared: false,
                }),
            },
            {
                name: 'maintain-and-logger',
                enters: ['maintain-and-logger'],
                build: () => ({
                    op: 'maintain-and-logger',
                    withRequest: false,
                    preExpose: 'none',
                    serialMode: 'uuid',
                    authenticated: true,
                    staleSessionCleared: false,
                }),
            },
            {
                name: 'bound-dispatch',
                enters: ['bound-dispatch'],
                build: () => ({
                    op: 'bound-dispatch',
                    withRequest: true,
                    preExpose: 'clean',
                    serialMode: 'uuid',
                    authenticated: true,
                    staleSessionCleared: false,
                }),
            },
        ],
    },
    reached: (h) => [h.op],
    async driver(history, observe) {
        const mod = await loadIndex(observe)
        if (!mod) return
        switch (history.op) {
            case 'respond-and-actor':
                await driveRespondAndActor(mod, history, observe)
                break
            case 'serial-propagation':
                await driveSerialPropagation(mod, history, observe)
                break
            case 'bulk-outcomes':
                await driveBulkOutcomes(mod, history, observe)
                break
            case 'maintain-and-logger':
                await driveMaintainAndLoggers(mod, history, observe)
                break
            case 'bound-dispatch':
                await driveBoundDispatch(mod, history, observe)
                break
            default:
                throw new Error(`Unhandled runtime op: ${String(history.op)}`)
        }
    },
    model: buildRuntimeModel,
    check: traceCheck('index/endpoints-respond-dispatch-and-bulk-maintain'),
    calibrations: [
        {
            name: 'rejects bulk failure losing fallback error code',
            law: 'index/endpoints-respond-dispatch-and-bulk-maintain',
            history: { constructed: 'bulk-outcomes' },
            corrupt: (trace) =>
                replaceAt(trace, 'bulkSequentialAndErrorShaping', (v) =>
                    typeof v === 'object' && v !== null
                        ? { ...v, nonApiErrFallback: { code: 'WRONG', message: 'Feedback operation failed' } }
                        : v,
                ),
        },
        {
            name: 'rejects maintainFeedback inheriting caller session',
            law: 'index/endpoints-respond-dispatch-and-bulk-maintain',
            history: { constructed: 'maintain-and-logger' },
            corrupt: (trace) =>
                replaceAt(trace, 'maintainServerOnlyAndLoggers', (v) =>
                    typeof v === 'object' && v !== null ? { ...v, callerSessionForcedNull: false } : v,
                ),
        },
    ],
})
