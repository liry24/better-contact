/*
This oracle owns client helper utilities (`packages/better-feedback/src/client-helpers.ts`) and the Nanostores
list-query plugin (`packages/better-feedback/src/client-query.ts`).

```ts
const submitter = createFeedbackSubmitter(createFn)
await submitter.submit({ body: 'hello', extra: undefined }) // identical retries reuse one idempotencyKey
const view = authClient.feedbackQuery.createListQuery('ticket')
await view.refetch() // unmounted refetch runs one request without mount self-abort
```

Naive request wrappers drop idempotency key reuse on retry, fail to strip `LIKE` wildcards cleanly, mutate
caller arrays during bulk reconciliation, or let Better Auth mount listeners self-abort unmounted queries and
leak previous users' lists across `$sessionSignal` transitions.

The laws.
1. `client/helpers-submitter-mutate-bulk-query`: `createFeedbackSubmitter` computes deterministic key-order/undefined
   and type-safe signatures, reuses `pendingKey` across identical retries, rotates on data change or
   `FEEDBACK_IDEMPOTENCY_CONFLICT`, deduplicates identical in-flight submits while rejecting distinct concurrent
   submissions (`409 FEEDBACK_SUBMISSION_IN_FLIGHT`), normalizes `replayed`/`output: 'failed'`/`Error` throws;
   `mutateFeedbackRecord` handles reload/retry/`retryIf`/non-numeric fallback/latest record propagation;
   `applyFeedbackBulkResult` validates lengths/IDs/operations and updates records immutably; `buildFeedbackListQuery`
   normalizes cursors, array/map filters, and `search.term`.
2. `client/query-lifecycle-and-isolation`: `feedbackQueryClient` registers `$feedbackSignal` for all mutation paths;
   `createListQuery` initializes state cleanly across Node, missing atoms, and getter-only atoms, executes single-flight
   unmounted `refetch()` without self-abort, supersedes stale requests via `AbortController`, manages
   `nextPage`/`prevPage`/`resetPage` cursor history, normalizes errors (clearing data on `401`), resets scope across
   mounted and unmounted `onSet(sessionAtom)` + `$sessionSignal` transitions (including fail-closed
   `session.refetch()`), and stops/unsubscribes all effects cleanly on `dispose()`.

How the oracle knows.
Controlled in-memory deferred fetches and Nanostores atoms drive both pure helpers and asynchronous lifecycle
races deterministically against independent specification models.

Limits.
Uses explicit deferred fetch mocks and Nanostores `atom` stores inside Vitest; HTTP cookie transport is exercised in
`test/integration/client-query.test.ts`.
*/
import { oracleProperty } from '@tanstack/oracles'
import { atom, cleanStores } from 'nanostores'

import type { FeedbackFetchResponse, NormalizedCreateResult } from '../../packages/better-feedback/src/client-helpers'
import { errorClass, fc, outcome, replaceAt, SEEDS, settled, traceCheck, weighted } from './support'
import type { Arbitrary, Entry, Observe } from './support'

type MockRawCreate =
    | {
          model: 'f' | 'feedback'
          id: string
          revision: number
          record: Record<string, unknown> | null
          output: 'ok' | 'failed'
          hooks: { status: 'skipped'; failed: string[] }
          changed: boolean
          accepted: true
          replayed: false
      }
    | {
          model: 'f' | 'feedback'
          id: string
          accepted: true
          replayed: true
      }

type MockCreateFn = (input: {
    data: Record<string, unknown>
    idempotencyKey: string
}) => Promise<FeedbackFetchResponse<MockRawCreate>>

class JsonBox {
    v: number
    constructor(v: number) {
        this.v = v
    }
    toJSON() {
        return { v: this.v }
    }
}

class JsonVal {
    val: unknown
    constructor(val: unknown) {
        this.val = val
    }
    toJSON() {
        return this.val
    }
}

function sampleNamedFn() {}
function sampleNamedFnB() {}
function sampleJsonFn() {
    return { v: 1 }
}

function noop() {}

async function verifyAsync(makePromise: () => Promise<void>) {
    let done = false
    const p = makePromise().then(() => {
        done = true
    })
    const before = done
    await p
    return !before && done
}

async function reusesKey(
    createSubmitter: ClientHelpersModule['createFeedbackSubmitter'],
    a: Record<string, unknown>,
    b: Record<string, unknown>,
): Promise<boolean> {
    let s = 0
    const sub = createSubmitter<MockCreateFn>(() => Promise.resolve({ data: null, error: { status: 503 } }), {
        generateKey: () => `pair_${String(++s).padStart(14, '0')}`,
    })
    await sub.submit(a)
    const first = sub.pendingKey
    await sub.submit(b)
    return sub.pendingKey === first
}

function snapResp(res: Record<string, unknown>) {
    return {
        hasData: Object.hasOwn(res, 'data'),
        data: res.data,
        hasError: Object.hasOwn(res, 'error'),
        error: res.error,
    }
}

function snapState(state: Record<string, unknown>) {
    return {
        data: Object.hasOwn(state, 'data') ? state.data : '__MISSING__',
        error: Object.hasOwn(state, 'error') ? state.error : '__MISSING__',
        isPending: Object.hasOwn(state, 'isPending') ? state.isPending : '__MISSING__',
        isRefetching: Object.hasOwn(state, 'isRefetching') ? state.isRefetching : '__MISSING__',
        hasRefetch: Object.hasOwn(state, 'refetch') && typeof state.refetch === 'function',
    }
}

function serializeFilterValue(val: unknown): unknown {
    if (val instanceof Date) {
        return { __date: Number.isFinite(val.getTime()) ? val.toISOString() : 'invalid' }
    }
    if (Array.isArray(val)) return val.map((item) => serializeFilterValue(item))
    return val
}

function serializeBuilderOut(out: Record<string, unknown>): Record<string, unknown> {
    if (!Array.isArray(out.filters)) return out
    return {
        ...out,
        filters: out.filters.map((term: Record<string, unknown>) => ({
            ...term,
            value: serializeFilterValue(term.value),
        })),
    }
}

function snapshotReceivedData(data: unknown): unknown {
    if (data === null || typeof data !== 'object') return '__BAD_DATA__'
    return Object.entries(data).map(([k, v]) => [k, v === undefined ? '__UNDEF__' : v])
}

function makeStaticSuccessFetch(recordId: string) {
    return async (_url: string, opts: { onSuccess?: (ctx: { data: unknown }) => void }) => {
        opts.onSuccess?.({ data: { records: [{ id: recordId }], hasMore: false, nextCursor: null } })
    }
}

type ClientHelpersModule = typeof import('../../packages/better-feedback/src/client-helpers')
type ClientQueryModule = typeof import('../../packages/better-feedback/src/client-query')

async function loadModules(
    observe: Observe,
): Promise<{ helpers: ClientHelpersModule; query: ClientQueryModule } | undefined> {
    try {
        const [helpers, query] = await Promise.all([
            import('../../packages/better-feedback/src/client-helpers'),
            import('../../packages/better-feedback/src/client-query'),
        ])
        return { helpers, query }
    } catch (error) {
        observe('module load', { threw: errorClass(error) })
        return undefined
    }
}

type Deferred<T> = {
    promise: Promise<T>
    resolve: (value: T) => void
    reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

type SubmitterScenario =
    | 'retry-reuse-then-edit-rotate'
    | 'conflict-clears-pending-key'
    | 'inflight-dedupe-and-different-409'
    | 'replayed-and-output-failed'
    | 'throw-error-and-non-error'
    | 'invalid-generated-key-throws'
    | 'reset-while-inflight-preserves-new-key'
    | 'signature-exotics-equiv-and-sep'
    | 'default-random-uuid-key'

type MutateScenario =
    | 'first-ok'
    | 'non-conflict-error'
    | 'conflict-no-policy-409'
    | 'conflict-no-policy-code'
    | 'conflict-read-error'
    | 'conflict-reload'
    | 'retry-if-false'
    | 'retry-ok-updates-latest-record'
    | 'retry-ok-no-record-keeps-latest'
    | 'retry-non-numeric-rev-and-null-latest'
    | 'retry-ok-null-and-prim-data'
    | 'retry-failed-returns-error'

type BulkScenario =
    | 'ok-mixed-mutations-and-delete'
    | 'delete-missing-id-and-transition-non-string'
    | 'len-mismatch-err'
    | 'fail-id-mismatch-err'
    | 'unexpected-delete-err'
    | 'unexpected-mutation-err'
    | 'mut-id-mismatch-err'

type BuilderScenario =
    | 'undefined-query'
    | 'full-array-and-clean'
    | 'filter-map-in-and-invalid-drop'
    | 'blank-and-nonobject-filters'

type HelpersHistory =
    | { readonly op: 'submitter'; readonly scenario: SubmitterScenario }
    | { readonly op: 'mutate'; readonly scenario: MutateScenario }
    | { readonly op: 'bulk'; readonly scenario: BulkScenario }
    | { readonly op: 'builder'; readonly scenario: BuilderScenario }

const SUBMITTER_SCENARIOS: readonly SubmitterScenario[] = [
    'retry-reuse-then-edit-rotate',
    'conflict-clears-pending-key',
    'inflight-dedupe-and-different-409',
    'replayed-and-output-failed',
    'throw-error-and-non-error',
    'invalid-generated-key-throws',
    'reset-while-inflight-preserves-new-key',
    'signature-exotics-equiv-and-sep',
    'default-random-uuid-key',
]

const MUTATE_SCENARIOS: readonly MutateScenario[] = [
    'first-ok',
    'non-conflict-error',
    'conflict-no-policy-409',
    'conflict-no-policy-code',
    'conflict-read-error',
    'conflict-reload',
    'retry-if-false',
    'retry-ok-updates-latest-record',
    'retry-ok-no-record-keeps-latest',
    'retry-non-numeric-rev-and-null-latest',
    'retry-ok-null-and-prim-data',
    'retry-failed-returns-error',
]

const BULK_SCENARIOS: readonly BulkScenario[] = [
    'ok-mixed-mutations-and-delete',
    'delete-missing-id-and-transition-non-string',
    'len-mismatch-err',
    'fail-id-mismatch-err',
    'unexpected-delete-err',
    'unexpected-mutation-err',
    'mut-id-mismatch-err',
]

const BUILDER_SCENARIOS: readonly BuilderScenario[] = [
    'undefined-query',
    'full-array-and-clean',
    'filter-map-in-and-invalid-drop',
    'blank-and-nonobject-filters',
]

const CONSTRUCTED_HELPERS: { name: string; enters: string[]; h: HelpersHistory }[] = [
    {
        name: 'submitter-retry-and-rotate',
        enters: ['submitter-ok'],
        h: { op: 'submitter', scenario: 'retry-reuse-then-edit-rotate' },
    },
    {
        name: 'submitter-conflict',
        enters: ['submitter-conflict-or-inflight'],
        h: { op: 'submitter', scenario: 'conflict-clears-pending-key' },
    },
    {
        name: 'submitter-inflight-409',
        enters: ['submitter-conflict-or-inflight'],
        h: { op: 'submitter', scenario: 'inflight-dedupe-and-different-409' },
    },
    {
        name: 'submitter-replayed-failed',
        enters: ['submitter-ok'],
        h: { op: 'submitter', scenario: 'replayed-and-output-failed' },
    },
    {
        name: 'submitter-throws',
        enters: ['submitter-ok'],
        h: { op: 'submitter', scenario: 'throw-error-and-non-error' },
    },
    {
        name: 'submitter-bad-key-throws',
        enters: ['helpers-threw'],
        h: { op: 'submitter', scenario: 'invalid-generated-key-throws' },
    },
    {
        name: 'submitter-reset-inflight',
        enters: ['submitter-ok'],
        h: { op: 'submitter', scenario: 'reset-while-inflight-preserves-new-key' },
    },
    {
        name: 'submitter-exotics',
        enters: ['submitter-ok'],
        h: { op: 'submitter', scenario: 'signature-exotics-equiv-and-sep' },
    },
    {
        name: 'submitter-default-uuid',
        enters: ['submitter-ok'],
        h: { op: 'submitter', scenario: 'default-random-uuid-key' },
    },
    { name: 'mutate-first-ok', enters: ['mutate-checked'], h: { op: 'mutate', scenario: 'first-ok' } },
    { name: 'mutate-non-conflict', enters: ['mutate-checked'], h: { op: 'mutate', scenario: 'non-conflict-error' } },
    {
        name: 'mutate-no-policy-409',
        enters: ['mutate-checked'],
        h: { op: 'mutate', scenario: 'conflict-no-policy-409' },
    },
    {
        name: 'mutate-no-policy-code',
        enters: ['mutate-checked'],
        h: { op: 'mutate', scenario: 'conflict-no-policy-code' },
    },
    { name: 'mutate-read-error', enters: ['mutate-checked'], h: { op: 'mutate', scenario: 'conflict-read-error' } },
    { name: 'mutate-reload', enters: ['mutate-checked'], h: { op: 'mutate', scenario: 'conflict-reload' } },
    { name: 'mutate-retry-if-false', enters: ['mutate-checked'], h: { op: 'mutate', scenario: 'retry-if-false' } },
    {
        name: 'mutate-retry-updates-latest',
        enters: ['mutate-checked'],
        h: { op: 'mutate', scenario: 'retry-ok-updates-latest-record' },
    },
    {
        name: 'mutate-retry-no-record',
        enters: ['mutate-checked'],
        h: { op: 'mutate', scenario: 'retry-ok-no-record-keeps-latest' },
    },
    {
        name: 'mutate-retry-fallback',
        enters: ['mutate-checked'],
        h: { op: 'mutate', scenario: 'retry-non-numeric-rev-and-null-latest' },
    },
    {
        name: 'mutate-retry-null-prim',
        enters: ['mutate-checked'],
        h: { op: 'mutate', scenario: 'retry-ok-null-and-prim-data' },
    },
    {
        name: 'mutate-retry-failed',
        enters: ['mutate-checked'],
        h: { op: 'mutate', scenario: 'retry-failed-returns-error' },
    },
    {
        name: 'bulk-reconciles-mixed',
        enters: ['bulk-applied'],
        h: { op: 'bulk', scenario: 'ok-mixed-mutations-and-delete' },
    },
    {
        name: 'bulk-missing-ids',
        enters: ['bulk-applied'],
        h: { op: 'bulk', scenario: 'delete-missing-id-and-transition-non-string' },
    },
    { name: 'bulk-len-err', enters: ['helpers-threw'], h: { op: 'bulk', scenario: 'len-mismatch-err' } },
    { name: 'bulk-fail-id-err', enters: ['helpers-threw'], h: { op: 'bulk', scenario: 'fail-id-mismatch-err' } },
    {
        name: 'bulk-unexpected-del-err',
        enters: ['helpers-threw'],
        h: { op: 'bulk', scenario: 'unexpected-delete-err' },
    },
    {
        name: 'bulk-unexpected-mut-err',
        enters: ['helpers-threw'],
        h: { op: 'bulk', scenario: 'unexpected-mutation-err' },
    },
    { name: 'bulk-mut-id-err', enters: ['helpers-threw'], h: { op: 'bulk', scenario: 'mut-id-mismatch-err' } },
    { name: 'builder-undefined', enters: ['builder-normalized'], h: { op: 'builder', scenario: 'undefined-query' } },
    {
        name: 'builder-full-array',
        enters: ['builder-normalized'],
        h: { op: 'builder', scenario: 'full-array-and-clean' },
    },
    {
        name: 'builder-map',
        enters: ['builder-normalized'],
        h: { op: 'builder', scenario: 'filter-map-in-and-invalid-drop' },
    },
    {
        name: 'builder-blank',
        enters: ['builder-normalized'],
        h: { op: 'builder', scenario: 'blank-and-nonobject-filters' },
    },
]

const helpersArbitrary: Arbitrary<HelpersHistory> = weighted(
    [4, fc.record({ op: fc.constant('submitter' as const), scenario: fc.constantFrom(...SUBMITTER_SCENARIOS) })],
    [4, fc.record({ op: fc.constant('mutate' as const), scenario: fc.constantFrom(...MUTATE_SCENARIOS) })],
    [3, fc.record({ op: fc.constant('bulk' as const), scenario: fc.constantFrom(...BULK_SCENARIOS) })],
    [2, fc.record({ op: fc.constant('builder' as const), scenario: fc.constantFrom(...BUILDER_SCENARIOS) })],
)

function reachHelpers(h: HelpersHistory): string[] {
    if (h.op === 'submitter') {
        return [
            h.scenario === 'invalid-generated-key-throws'
                ? 'helpers-threw'
                : h.scenario === 'inflight-dedupe-and-different-409' || h.scenario === 'conflict-clears-pending-key'
                  ? 'submitter-conflict-or-inflight'
                  : 'submitter-ok',
        ]
    }
    if (h.op === 'mutate') return ['mutate-checked']
    if (h.op === 'bulk') return [h.scenario.endsWith('-err') ? 'helpers-threw' : 'bulk-applied']
    return ['builder-normalized']
}

function modelHelpers(h: HelpersHistory): unknown {
    if (h.op === 'submitter') {
        switch (h.scenario) {
            case 'retry-reuse-then-edit-rotate':
                return {
                    returned: {
                        pendingBefore: null,
                        calls: [
                            {
                                key: 'key_0000000000000001',
                                data: [
                                    ['a', 1],
                                    ['u', '__UNDEF__'],
                                ],
                            },
                            { key: 'key_0000000000000001', data: [['a', 1]] },
                            { key: 'key_0000000000000002', data: [['a', 2]] },
                        ],
                        r1: { hasData: true, data: null, hasError: true, error: { status: 503 } },
                        r3: {
                            hasData: true,
                            data: {
                                model: 'f',
                                id: 'id_2',
                                accepted: true,
                                replayed: false,
                                revision: 0,
                                record: { id: 'id_2' },
                                output: 'ok',
                                hooks: { status: 'skipped', failed: [] },
                            },
                            hasError: true,
                            error: null,
                        },
                        pendingAfterErr: 'key_0000000000000001',
                        sameKeyOnRetry: true,
                        okId: 'id_2',
                        pendingAfterOk: null,
                    },
                }
            case 'conflict-clears-pending-key':
                return {
                    returned: {
                        r1: {
                            hasData: true,
                            data: null,
                            hasError: true,
                            error: { code: 'FEEDBACK_IDEMPOTENCY_CONFLICT', status: 409 },
                        },
                        r2: {
                            hasData: true,
                            data: {
                                model: 'f',
                                id: 'ok',
                                accepted: true,
                                replayed: true,
                                revision: null,
                                record: null,
                                output: null,
                                hooks: null,
                            },
                            hasError: true,
                            error: null,
                        },
                        pendingAfterConflict: null,
                        retryKey: 'key_0000000000000002',
                    },
                }
            case 'inflight-dedupe-and-different-409':
                return {
                    returned: {
                        samePromise: true,
                        diffRes: {
                            hasData: true,
                            data: null,
                            hasError: true,
                            error: {
                                code: 'FEEDBACK_SUBMISSION_IN_FLIGHT',
                                status: 409,
                                message: 'A different submission is already in progress',
                            },
                        },
                        firstId: 'id_1',
                        callsCount: 1,
                    },
                }
            case 'replayed-and-output-failed':
                return {
                    returned: {
                        replayedNorm: {
                            model: 'feedback',
                            id: 'rep_1',
                            accepted: true,
                            replayed: true,
                            revision: null,
                            record: null,
                            output: null,
                            hooks: null,
                        },
                        failedOutNorm: {
                            model: 'feedback',
                            id: 'fail_1',
                            accepted: true,
                            replayed: false,
                            revision: 2,
                            record: null,
                            output: 'failed',
                            hooks: { status: 'skipped', failed: [] },
                        },
                    },
                }
            case 'throw-error-and-non-error':
                return {
                    returned: {
                        errObjRes: {
                            hasData: true,
                            data: null,
                            hasError: true,
                            error: { code: 'FEEDBACK_REQUEST_FAILED', message: 'net boom' },
                        },
                        nonErrRes: {
                            hasData: true,
                            data: null,
                            hasError: true,
                            error: { code: 'FEEDBACK_REQUEST_FAILED', message: 'Feedback submission failed' },
                        },
                    },
                }
            case 'invalid-generated-key-throws':
                return {
                    threw: 'Error',
                    message: 'Feedback submitter idempotencyKey must be 16-128 ASCII [A-Za-z0-9_-] characters',
                }
            case 'reset-while-inflight-preserves-new-key':
                return {
                    returned: {
                        pendingAfterResetAndSecondStart: 'key_0000000000000002',
                        pendingAfterFirstSettles: 'key_0000000000000002',
                        p2SameDuring: true,
                        diffCodeDuring: 'FEEDBACK_SUBMISSION_IN_FLIGHT',
                        pendingAfterSecondSettles: null,
                        freshAfterReset: true,
                    },
                }
            case 'signature-exotics-equiv-and-sep':
                return {
                    returned: {
                        equivAllTrue: true,
                        sepAllFalse: true,
                        equivCount: 9,
                        sepCount: 29,
                    },
                }
            case 'default-random-uuid-key':
                return { returned: { validKey: true, pendingDuring: true, pendingAfter: null } }
            default:
                throw new Error(`Unhandled submitter scenario: ${JSON.stringify(h)}`)
        }
    }
    if (h.op === 'mutate') {
        switch (h.scenario) {
            case 'first-ok':
                return {
                    returned: {
                        out: { data: { ok: true }, error: null, conflict: false, latest: null },
                        targetsSent: [{ id: 'r1', revision: 1 }],
                        readTargets: [],
                    },
                }
            case 'non-conflict-error':
                return {
                    returned: {
                        out: { data: null, error: { code: 'SERVER', status: 500 }, conflict: false, latest: null },
                        targetsSent: [{ id: 'r1', revision: 1 }],
                        readTargets: [],
                    },
                }
            case 'conflict-no-policy-409':
                return {
                    returned: {
                        out: { data: null, error: { status: 409 }, conflict: true, latest: null },
                        targetsSent: [{ id: 'r1', revision: 1 }],
                        readTargets: [],
                    },
                }
            case 'conflict-no-policy-code':
                return {
                    returned: {
                        out: { data: null, error: { code: 'FEEDBACK_CONFLICT' }, conflict: true, latest: null },
                        targetsSent: [{ id: 'r1', revision: 1 }],
                        readTargets: [],
                    },
                }
            case 'conflict-read-error':
                return {
                    returned: {
                        out: { data: null, error: { code: 'READ_FAIL', status: 404 }, conflict: true, latest: null },
                        targetsSent: [{ id: 'r1', revision: 1 }],
                        readTargets: [{ id: 'r1' }],
                    },
                }
            case 'conflict-reload':
                return {
                    returned: {
                        out: {
                            data: null,
                            error: { status: 409, code: 'FEEDBACK_CONFLICT' },
                            conflict: true,
                            latest: { id: 'r1', revision: 3 },
                        },
                        targetsSent: [{ id: 'r1', revision: 1 }],
                        readTargets: [{ id: 'r1' }],
                    },
                }
            case 'retry-if-false':
                return {
                    returned: {
                        out: {
                            data: null,
                            error: { status: 409 },
                            conflict: true,
                            latest: { id: 'r1', revision: 3 },
                        },
                        targetsSent: [{ id: 'r1', revision: 1 }],
                        readTargets: [{ id: 'r1' }],
                    },
                }
            case 'retry-ok-updates-latest-record':
                return {
                    returned: {
                        out: {
                            data: { record: { id: 'r1', revision: 4 } },
                            error: null,
                            conflict: false,
                            latest: { id: 'r1', revision: 4 },
                        },
                        targetsSent: [
                            { id: 'r1', revision: 1 },
                            { id: 'r1', revision: 3 },
                        ],
                        readTargets: [{ id: 'r1' }],
                    },
                }
            case 'retry-ok-no-record-keeps-latest':
                return {
                    returned: {
                        out: {
                            data: { record: null, deleted: true },
                            error: null,
                            conflict: false,
                            latest: { id: 'r1', revision: 3 },
                        },
                        targetsSent: [
                            { id: 'r1', revision: 1 },
                            { id: 'r1', revision: 3 },
                        ],
                        readTargets: [{ id: 'r1' }],
                    },
                }
            case 'retry-non-numeric-rev-and-null-latest':
                return {
                    returned: {
                        outStaleRev: {
                            data: 'ok-primitive',
                            error: null,
                            conflict: false,
                            latest: { id: 'r1', revision: 'stale' },
                        },
                        outMissingRev: {
                            data: { ok: true },
                            error: null,
                            conflict: false,
                            latest: { id: 'r1' },
                        },
                        outNullLatest: {
                            data: null,
                            error: null,
                            conflict: false,
                            latest: null,
                        },
                        revisions: [1, 1, 1, 1, 1, 1],
                    },
                }
            case 'retry-ok-null-and-prim-data':
                return {
                    returned: {
                        outNullData: {
                            data: null,
                            error: null,
                            conflict: false,
                            latest: { id: 'r1', revision: 3 },
                        },
                        outNumData: {
                            data: 42,
                            error: null,
                            conflict: false,
                            latest: { id: 'r1', revision: 3 },
                        },
                        outObjNoRecord: {
                            data: { ok: true },
                            error: null,
                            conflict: false,
                            latest: { id: 'r1', revision: 3 },
                        },
                    },
                }
            case 'retry-failed-returns-error':
                return {
                    returned: {
                        out: {
                            data: null,
                            error: { code: 'FEEDBACK_CONFLICT', status: 409 },
                            conflict: true,
                            latest: { id: 'r1', revision: 3 },
                        },
                        targetsSent: [
                            { id: 'r1', revision: 1 },
                            { id: 'r1', revision: 3 },
                        ],
                        readTargets: [{ id: 'r1' }],
                    },
                }
            default:
                throw new Error(`Unhandled mutate scenario: ${JSON.stringify(h)}`)
        }
    }
    if (h.op === 'bulk') {
        switch (h.scenario) {
            case 'ok-mixed-mutations-and-delete':
                return {
                    returned: {
                        res: {
                            records: [
                                { id: '1', revision: 2, state: 'open' },
                                { id: '2', revision: 5, state: 'closed' },
                            ],
                            conflictIds: ['c1'],
                            outputFailedIds: ['2'],
                            failures: [
                                { id: 'c1', code: 'FEEDBACK_CONFLICT', message: 'conflict1' },
                                { id: 'c1', code: 'FEEDBACK_CONFLICT', message: 'conflict2' },
                                { id: 'f2', code: 'FEEDBACK_FORBIDDEN', message: 'denied' },
                            ],
                        },
                        recordKeys: ['0', '1'],
                        origUnchanged: true,
                    },
                }
            case 'delete-missing-id-and-transition-non-string':
                return {
                    returned: {
                        res: {
                            records: [{ id: '1', revision: 4, state: 'open' }],
                            conflictIds: [],
                            outputFailedIds: ['1', '999'],
                            failures: [],
                        },
                        recordKeys: ['0'],
                        origUnchanged: true,
                    },
                }
            case 'len-mismatch-err':
                return {
                    threw: 'RangeError',
                    message: 'Bulk items length (2) does not match bulk results length (1)',
                }
            case 'fail-id-mismatch-err':
                return { threw: 'RangeError', message: 'Bulk failure ID mismatch at index 0: expected a, got b' }
            case 'unexpected-delete-err':
                return {
                    threw: 'RangeError',
                    message: 'Bulk result operation mismatch at index 0: expected update for a, got delete',
                }
            case 'unexpected-mutation-err':
                return {
                    threw: 'RangeError',
                    message: 'Bulk result operation mismatch at index 0: expected delete for a, got mutation',
                }
            case 'mut-id-mismatch-err':
                return { threw: 'RangeError', message: 'Bulk result ID mismatch at index 0: expected a, got b' }
            default:
                throw new Error(`Unhandled bulk scenario: ${JSON.stringify(h)}`)
        }
    }
    switch (h.scenario) {
        case 'undefined-query':
            return { returned: {} }
        case 'full-array-and-clean':
            return {
                returned: {
                    cursor: 'c1',
                    limit: 0,
                    filters: [
                        { field: 'state', value: 'open' },
                        { field: 'priority', value: [1, 2], operator: 'in' },
                        { field: 'created', value: { __date: '2023-11-14T22:13:20.000Z' } },
                        { field: 'score', value: 42 },
                        { field: 'active', value: true },
                    ],
                    orderBy: { field: 'createdAt', direction: 'desc' },
                    search: { field: 'title', term: 'bugfix' },
                    count: true,
                },
            }
        case 'filter-map-in-and-invalid-drop':
            return {
                returned: {
                    filters: [
                        { field: 'tags', operator: 'in', value: ['a', 'b'] },
                        { field: 'closed', value: null },
                        { field: 'flag', value: false },
                        { field: 'at', value: { __date: '2023-11-14T22:13:20.000Z' } },
                    ],
                    count: false,
                },
            }
        case 'blank-and-nonobject-filters':
            return {
                returned: {
                    blank: {},
                    nullFilters: { count: false },
                    primFilters: { limit: 3 },
                },
            }
        default:
            throw new Error(`Unhandled builder scenario: ${JSON.stringify(h)}`)
    }
}

oracleProperty({
    id: 'client/helpers-submitter-mutate-bulk-query',
    owns: ['packages/better-feedback/src/client-helpers.ts'],
    law: {
        statement:
            'For every client helper input, createFeedbackSubmitter maintains idempotency keys per canonical payload across retries, in-flight deduplication/conflict rejection, and response normalization; mutateFeedbackRecord implements reload/retry policies; applyFeedbackBulkResult reconciles batches immutably with positional validation; and buildFeedbackListQuery normalizes filters, cursors, and escaped searches.',
        authority: 'packages/better-feedback/src/client-helpers.ts and test/unit/client-helpers.test.ts',
        limits: 'Drives async helper callbacks with deterministic deferred mocks.',
    },
    histories: {
        arbitrary: helpersArbitrary,
        states: [
            'submitter-ok',
            'submitter-conflict-or-inflight',
            'mutate-checked',
            'bulk-applied',
            'builder-normalized',
            'helpers-threw',
        ],
        runs: 60,
        fixedSeeds: SEEDS,
        constructed: CONSTRUCTED_HELPERS.map((c) => ({
            name: c.name,
            enters: c.enters,
            build: (): HelpersHistory => c.h,
        })),
    },
    work: { ratio: 1.01 },
    reached: reachHelpers,
    model: (h): readonly Entry[] => [[h.op, modelHelpers(h)]],
    driver: async (h, observe) => {
        const mods = await loadModules(observe)
        if (!mods) return
        const { applyFeedbackBulkResult, buildFeedbackListQuery, createFeedbackSubmitter, mutateFeedbackRecord } =
            mods.helpers

        if (h.op === 'submitter') {
            let seq = 0
            const nextKey = () => `key_${String(++seq).padStart(16, '0')}`
            observe(
                'submitter',
                await settled(async () => {
                    if (h.scenario === 'invalid-generated-key-throws') {
                        const sub = createFeedbackSubmitter<MockCreateFn>(
                            () => Promise.resolve({ data: null, error: { status: 500 } }),
                            { generateKey: () => 'too-short' },
                        )
                        return sub.submit({ msg: 'x' })
                    }
                    if (h.scenario === 'default-random-uuid-key') {
                        const d = createDeferred<FeedbackFetchResponse<MockRawCreate>>()
                        const seenKeys: string[] = []
                        const sub = createFeedbackSubmitter<MockCreateFn>(({ idempotencyKey }) => {
                            seenKeys.push(idempotencyKey)
                            return d.promise
                        })
                        const p = sub.submit({ msg: 'uuid' })
                        const during = sub.pendingKey === seenKeys[0]
                        d.resolve({
                            data: {
                                model: 'f',
                                id: '1',
                                revision: 0,
                                record: { id: '1' },
                                output: 'ok',
                                hooks: { status: 'skipped', failed: [] },
                                changed: true,
                                accepted: true,
                                replayed: false,
                            },
                            error: null,
                        })
                        await p
                        return {
                            validKey: /^[A-Za-z0-9_-]{16,128}$/u.test(seenKeys[0] ?? ''),
                            pendingDuring: during,
                            pendingAfter: sub.pendingKey,
                        }
                    }
                    if (h.scenario === 'retry-reuse-then-edit-rotate') {
                        const calls: { key: string; data: unknown }[] = []
                        let call = 0
                        const sub = createFeedbackSubmitter<MockCreateFn>(
                            (input) => {
                                calls.push({ key: input.idempotencyKey, data: snapshotReceivedData(input.data) })
                                call++
                                if (call <= 2) {
                                    return Promise.resolve({ data: null, error: { status: 503 } })
                                }
                                return Promise.resolve({
                                    data: {
                                        model: 'f',
                                        id: `id_${call - 1}`,
                                        revision: 0,
                                        record: { id: `id_${call - 1}` },
                                        output: 'ok',
                                        hooks: { status: 'skipped', failed: [] },
                                        changed: true,
                                        accepted: true,
                                        replayed: false,
                                    },
                                    error: null,
                                })
                            },
                            { generateKey: nextKey },
                        )
                        const pendingBefore = sub.pendingKey
                        const r1 = await sub.submit({ a: 1, u: undefined })
                        const pendingAfterErr = sub.pendingKey
                        await sub.submit({ a: 1 })
                        const sameKeyOnRetry = sub.pendingKey === pendingAfterErr
                        const r3 = await sub.submit({ a: 2 })
                        return {
                            pendingBefore,
                            calls,
                            r1: snapResp(r1),
                            r3: snapResp(r3),
                            pendingAfterErr,
                            sameKeyOnRetry,
                            okId: (r3.data as NormalizedCreateResult | null)?.id ?? null,
                            pendingAfterOk: sub.pendingKey,
                        }
                    }
                    if (h.scenario === 'conflict-clears-pending-key') {
                        const callKeys: string[] = []
                        let call = 0
                        const sub = createFeedbackSubmitter<MockCreateFn>(
                            ({ idempotencyKey }) => {
                                callKeys.push(idempotencyKey)
                                call++
                                if (call === 1) {
                                    return Promise.resolve({
                                        data: null,
                                        error: { code: 'FEEDBACK_IDEMPOTENCY_CONFLICT', status: 409 },
                                    })
                                }
                                return Promise.resolve({
                                    data: { model: 'f', id: 'ok', accepted: true, replayed: true },
                                    error: null,
                                })
                            },
                            { generateKey: nextKey },
                        )
                        const r1 = await sub.submit({ msg: 'dup' })
                        const pendingAfterConflict = sub.pendingKey
                        const r2 = await sub.submit({ msg: 'dup' })
                        return {
                            r1: snapResp(r1),
                            r2: snapResp(r2),
                            pendingAfterConflict,
                            retryKey: callKeys[1] ?? null,
                        }
                    }
                    if (h.scenario === 'inflight-dedupe-and-different-409') {
                        const d = createDeferred<FeedbackFetchResponse<MockRawCreate>>()
                        let callsCount = 0
                        const sub = createFeedbackSubmitter<MockCreateFn>(
                            () => {
                                callsCount++
                                return d.promise
                            },
                            { generateKey: nextKey },
                        )
                        const p1 = sub.submit({ msg: 'same' })
                        const p2 = sub.submit({ msg: 'same' })
                        const diffRes = await sub.submit({ msg: 'other' })
                        d.resolve({
                            data: { model: 'f', id: 'id_1', accepted: true, replayed: true },
                            error: null,
                        })
                        const res1 = await p1
                        return {
                            samePromise: p1 === p2,
                            diffRes: snapResp(diffRes),
                            firstId: (res1.data as NormalizedCreateResult | null)?.id ?? null,
                            callsCount,
                        }
                    }
                    if (h.scenario === 'replayed-and-output-failed') {
                        let step = 0
                        const sub = createFeedbackSubmitter<MockCreateFn>(
                            () => {
                                step++
                                if (step === 1) {
                                    return Promise.resolve({
                                        data: { model: 'feedback', id: 'rep_1', accepted: true, replayed: true },
                                        error: null,
                                    })
                                }
                                return Promise.resolve({
                                    data: {
                                        model: 'feedback',
                                        id: 'fail_1',
                                        revision: 2,
                                        record: { id: 'fail_1' },
                                        output: 'failed',
                                        hooks: { status: 'skipped', failed: [] },
                                        changed: true,
                                        accepted: true,
                                        replayed: false,
                                    },
                                    error: null,
                                })
                            },
                            { generateKey: nextKey },
                        )
                        const r1 = await sub.submit({ step: 1 })
                        const r2 = await sub.submit({ step: 2 })
                        return { replayedNorm: r1.data, failedOutNorm: r2.data }
                    }
                    if (h.scenario === 'throw-error-and-non-error') {
                        let step = 0
                        const sub = createFeedbackSubmitter<MockCreateFn>(
                            () => {
                                step++
                                return Promise.reject(step === 1 ? new Error('net boom') : 'non-error')
                            },
                            { generateKey: nextKey },
                        )
                        return {
                            errObjRes: snapResp(await sub.submit({ a: 1 })),
                            nonErrRes: snapResp(await sub.submit({ a: 2 })),
                        }
                    }
                    if (h.scenario === 'reset-while-inflight-preserves-new-key') {
                        const d1 = createDeferred<FeedbackFetchResponse<MockRawCreate>>()
                        const d2 = createDeferred<FeedbackFetchResponse<MockRawCreate>>()
                        const d3 = createDeferred<FeedbackFetchResponse<MockRawCreate>>()
                        let n = 0
                        const sub = createFeedbackSubmitter<MockCreateFn>(
                            () => {
                                n++
                                return n === 1 ? d1.promise : n === 2 ? d2.promise : d3.promise
                            },
                            { generateKey: nextKey },
                        )
                        const p1 = sub.submit({ a: 1 })
                        sub.reset()
                        const p2 = sub.submit({ a: 2 })
                        const pendingAfterResetAndSecondStart = sub.pendingKey
                        d1.resolve({
                            data: { model: 'f', id: '1', accepted: true, replayed: true },
                            error: null,
                        })
                        await p1
                        const pendingAfterFirstSettles = sub.pendingKey
                        const p2SameDuring = sub.submit({ a: 2 }) === p2
                        const diffDuring = await sub.submit({ a: 3 })
                        d2.resolve({
                            data: { model: 'f', id: '2', accepted: true, replayed: true },
                            error: null,
                        })
                        await p2
                        const pendingAfterSecondSettles = sub.pendingKey
                        const p3 = sub.submit({ a: 4 })
                        sub.reset()
                        d3.resolve({ data: { model: 'f', id: '3', accepted: true, replayed: true }, error: null })
                        await p3
                        const p4 = sub.submit({ a: 5 })
                        d3.resolve({ data: { model: 'f', id: '4', accepted: true, replayed: true }, error: null })
                        const r4 = await p4
                        return {
                            pendingAfterResetAndSecondStart,
                            pendingAfterFirstSettles,
                            p2SameDuring,
                            diffCodeDuring: diffDuring.error?.code ?? null,
                            pendingAfterSecondSettles,
                            freshAfterReset: r4.data !== null,
                        }
                    }

                    const shared = { nested: 's' }
                    const cyc: Record<string, unknown> = { x: 1 }
                    cyc.self = cyc
                    const cycClone: Record<string, unknown> = { x: 1 }
                    cycClone.self = cycClone
                    const box1 = new JsonBox(1)
                    const box2 = new JsonBox(2)
                    const customProtoNoToJson = Object.assign(Object.create({ inh: 1 }) as object, { k: 2 })
                    const customProtoNonFnToJson = Object.assign(Object.create({ toJSON: 'nope' }) as object, { k: 2 })
                    const nullProtoWithToJson = Object.assign(Object.create(null) as Record<string, unknown>, {
                        toJSON: sampleJsonFn,
                    })

                    const sharedArr = [1, 2]
                    const equivPairs: [Record<string, unknown>, Record<string, unknown>][] = [
                        [{ a: 1, u: undefined }, { a: 1 }],
                        [
                            { a: 1, b: 2 },
                            { b: 2, a: 1 },
                        ],
                        [{ n: -0 }, { n: 0 }],
                        [{ v: [shared, shared] }, { v: [shared, { nested: 's' }] }],
                        [{ v: [sharedArr, sharedArr] }, { v: [sharedArr, [1, 2]] }],
                        [{ v: [cyc, cyc] }, { v: [cyc, cycClone] }],
                        [{ v: [box1, box1] }, { v: [box1, new JsonBox(1)] }],
                        [{ v: customProtoNoToJson }, { v: { k: 2 } }],
                        [{ v: customProtoNonFnToJson }, { v: { k: 2 } }],
                    ]
                    const sepPairs: [Record<string, unknown>, Record<string, unknown>][] = [
                        [{ v: [undefined] }, { v: [null] }],
                        [{ v: [undefined] }, { v: [['u']] }],
                        [{ n: Number.NaN }, { n: 'NaN' }],
                        [{ n: Number.NaN }, { n: ['n', 'NaN'] }],
                        [{ n: Number.NaN }, { n: 0 }],
                        [{ n: 0 }, { n: ['n', '0'] }],
                        [{ n: 0 }, { n: '0' }],
                        [{ n: Number.POSITIVE_INFINITY }, { n: Number.NEGATIVE_INFINITY }],
                        [{ n: Number.POSITIVE_INFINITY }, { n: 'Infinity' }],
                        [{ b: 10n }, { b: 20n }],
                        [{ b: 10n }, { b: '10' }],
                        [{ d: new Date(1_700_000_000_000) }, { d: new Date(1_700_000_000_001) }],
                        [{ d: new Date(1_700_000_000_000) }, { d: '2023-11-14T22:13:20.000Z' }],
                        [{ d: new Date(1_700_000_000_000) }, { d: new JsonVal('2023-11-14T22:13:20.000Z') }],
                        [{ d: new Date(1_700_000_000_000) }, { d: new Date('invalid') }],
                        [{ d: new Date('invalid') }, { d: 'invalid' }],
                        [{ d: new Date('invalid') }, { d: new JsonVal(null) }],
                        [{ s: Symbol('a') }, { s: Symbol('b') }],
                        [{ s: Symbol('a') }, { s: Symbol() }],
                        [{ s: Symbol() }, { s: '' }],
                        [{ f: sampleNamedFn }, { f: sampleNamedFnB }],
                        [{ f: sampleNamedFn }, { f: 'sampleNamedFn' }],
                        [{ v: [1, 2] }, { v: { 0: 1, 1: 2 } }],
                        [{ v: cyc }, { v: { x: 1, self: ['cycle'] } }],
                        [{ v: cyc }, { v: { x: 1, self: null } }],
                        [{ v: box1 }, { v: { v: 1 } }],
                        [{ v: box1 }, { v: box2 }],
                        [{ v: { toJSON: sampleJsonFn } }, { v: box1 }],
                        [{ v: nullProtoWithToJson }, { v: box1 }],
                    ]
                    const equivResults = await Promise.all(
                        equivPairs.map(([a, b]) => reusesKey(createFeedbackSubmitter, a, b)),
                    )
                    const sepResults = await Promise.all(
                        sepPairs.map(([a, b]) => reusesKey(createFeedbackSubmitter, a, b)),
                    )
                    return {
                        equivAllTrue: equivResults.every(Boolean),
                        sepAllFalse: sepResults.every((r) => !r),
                        equivCount: equivResults.length,
                        sepCount: sepResults.length,
                    }
                }),
            )
            return
        }

        if (h.op === 'mutate') {
            observe(
                'mutate',
                await settled(async () => {
                    if (h.scenario === 'retry-non-numeric-rev-and-null-latest') {
                        const revisions: number[] = []
                        const runWithLatest = (latestVal: unknown, dataVal: unknown) => {
                            let step = 0
                            return mutateFeedbackRecord<unknown, unknown>(
                                { id: 'r1', revision: 1 },
                                (t) => {
                                    revisions.push(t.revision)
                                    step++
                                    return Promise.resolve(
                                        step === 1
                                            ? { data: null, error: { code: 'FEEDBACK_CONFLICT' } }
                                            : { data: dataVal, error: null },
                                    )
                                },
                                {
                                    onConflict: 'retry',
                                    read: () => Promise.resolve({ data: { record: latestVal }, error: null }),
                                },
                            )
                        }
                        const outStaleRev = await runWithLatest({ id: 'r1', revision: 'stale' }, 'ok-primitive')
                        const outMissingRev = await runWithLatest({ id: 'r1' }, { ok: true })
                        const outNullLatest = await runWithLatest(null, null)
                        return { outStaleRev, outMissingRev, outNullLatest, revisions }
                    }
                    if (h.scenario === 'retry-ok-null-and-prim-data') {
                        const runRetriedData = (dataVal: unknown) => {
                            let step = 0
                            return mutateFeedbackRecord<unknown, { id: string; revision: number }>(
                                { id: 'r1', revision: 1 },
                                () => {
                                    step++
                                    return Promise.resolve(
                                        step === 1
                                            ? { data: null, error: { status: 409 } }
                                            : { data: dataVal, error: null },
                                    )
                                },
                                {
                                    onConflict: 'retry',
                                    read: () =>
                                        Promise.resolve({ data: { record: { id: 'r1', revision: 3 } }, error: null }),
                                },
                            )
                        }
                        return {
                            outNullData: await runRetriedData(null),
                            outNumData: await runRetriedData(42),
                            outObjNoRecord: await runRetriedData({ ok: true }),
                        }
                    }

                    const targetsSent: { id: string; revision: number }[] = []
                    const readTargets: { id: string }[] = []
                    let attempt = 0
                    const out = await mutateFeedbackRecord<unknown, { id: string; revision: number }>(
                        { id: 'r1', revision: 1 },
                        async (target): Promise<FeedbackFetchResponse<unknown>> => {
                            targetsSent.push({
                                id: Object.hasOwn(target, 'id') ? target.id : '__MISSING__',
                                revision: target.revision,
                            })
                            attempt++
                            if (h.scenario === 'first-ok') return { data: { ok: true }, error: null }
                            if (h.scenario === 'non-conflict-error') {
                                return { data: null, error: { code: 'SERVER', status: 500 } }
                            }
                            if (attempt === 1) {
                                const err =
                                    h.scenario === 'conflict-reload'
                                        ? { status: 409, code: 'FEEDBACK_CONFLICT' }
                                        : h.scenario === 'conflict-no-policy-code' ||
                                            h.scenario === 'conflict-read-error' ||
                                            h.scenario === 'retry-failed-returns-error'
                                          ? { code: 'FEEDBACK_CONFLICT' }
                                          : { status: 409 }
                                return { data: null, error: err }
                            }
                            if (h.scenario === 'conflict-reload') return { data: { ok: true }, error: null }
                            if (h.scenario === 'retry-ok-updates-latest-record') {
                                return { data: { record: { id: 'r1', revision: 4 } }, error: null }
                            }
                            if (h.scenario === 'retry-ok-no-record-keeps-latest') {
                                return { data: { record: null, deleted: true }, error: null }
                            }
                            return { data: null, error: { code: 'FEEDBACK_CONFLICT', status: 409 } }
                        },
                        h.scenario === 'conflict-no-policy-409' ||
                            h.scenario === 'conflict-no-policy-code' ||
                            h.scenario === 'first-ok' ||
                            h.scenario === 'non-conflict-error'
                            ? undefined
                            : {
                                  onConflict: h.scenario === 'conflict-reload' ? 'reload' : 'retry',
                                  read: (arg) => {
                                      readTargets.push({ id: Object.hasOwn(arg, 'id') ? arg.id : '__MISSING__' })
                                      return h.scenario === 'conflict-read-error'
                                          ? Promise.resolve({ data: null, error: { code: 'READ_FAIL', status: 404 } })
                                          : Promise.resolve({
                                                data: { record: { id: 'r1', revision: 3 } as never },
                                                error: null,
                                            })
                                  },
                                  ...(h.scenario === 'retry-if-false' ? { retryIf: () => Promise.resolve(false) } : {}),
                                  ...(h.scenario === 'retry-ok-updates-latest-record'
                                      ? { retryIf: () => Promise.resolve(true) }
                                      : {}),
                              },
                    )
                    return { out, targetsSent, readTargets }
                }),
            )
            return
        }

        if (h.op === 'bulk') {
            observe(
                'bulk',
                outcome(() => {
                    if (h.scenario === 'len-mismatch-err') {
                        return applyFeedbackBulkResult(
                            [],
                            [
                                { operation: 'delete', id: 'a' },
                                { operation: 'delete', id: 'b' },
                            ],
                            { results: [{ status: 'success', result: { deleted: true } }] },
                        )
                    }
                    if (h.scenario === 'fail-id-mismatch-err') {
                        return applyFeedbackBulkResult([], [{ operation: 'update', id: 'a' }], {
                            results: [{ status: 'failed', id: 'b', error: { code: 'ERR', message: 'no' } }],
                        })
                    }
                    if (h.scenario === 'unexpected-delete-err') {
                        return applyFeedbackBulkResult([], [{ operation: 'update', id: 'a' }], {
                            results: [{ status: 'success', result: { deleted: true } }],
                        })
                    }
                    if (h.scenario === 'unexpected-mutation-err') {
                        return applyFeedbackBulkResult([], [{ operation: 'delete', id: 'a' }], {
                            results: [
                                {
                                    status: 'success',
                                    result: { id: 'a', revision: 1, record: { id: 'a', revision: 1 }, output: 'ok' },
                                },
                            ],
                        })
                    }
                    if (h.scenario === 'mut-id-mismatch-err') {
                        return applyFeedbackBulkResult([], [{ operation: 'update', id: 'a' }], {
                            results: [
                                {
                                    status: 'success',
                                    result: { id: 'b', revision: 1, record: { id: 'b', revision: 1 }, output: 'ok' },
                                },
                            ],
                        })
                    }
                    if (h.scenario === 'delete-missing-id-and-transition-non-string') {
                        const orig: { id: string; revision: number; state?: string }[] = [
                            { id: '1', revision: 1, state: 'open' },
                        ]
                        const snap = JSON.stringify(orig)
                        const res = applyFeedbackBulkResult(
                            orig,
                            [
                                { operation: 'delete', id: 'missing' },
                                { operation: 'transition', id: '1', state: undefined },
                                { operation: 'update', id: '999' },
                                { operation: 'update', id: 'missing_ok' },
                            ],
                            {
                                results: [
                                    { status: 'success', result: { deleted: true } },
                                    {
                                        status: 'success',
                                        result: { id: '1', revision: 4, record: null, output: 'failed' },
                                    },
                                    {
                                        status: 'success',
                                        result: { id: '999', revision: 2, record: null, output: 'failed' },
                                    },
                                    {
                                        status: 'success',
                                        result: {
                                            id: 'missing_ok',
                                            revision: 7,
                                            record: { id: 'missing_ok', revision: 7 },
                                            output: 'ok',
                                        },
                                    },
                                ],
                            },
                        )
                        return {
                            res,
                            recordKeys: Object.keys(res.records),
                            origUnchanged: JSON.stringify(orig) === snap,
                        }
                    }
                    const orig = [
                        { id: '1', revision: 1, state: 'open' },
                        { id: '2', revision: 2, state: 'open' },
                        { id: '3', revision: 3, state: 'open' },
                    ] as const
                    const snap = JSON.stringify(orig)
                    const res = applyFeedbackBulkResult(
                        orig,
                        [
                            { operation: 'update', id: '1' },
                            { operation: 'transition', id: '2', state: 'closed' },
                            { operation: 'delete', id: '3' },
                            { operation: 'update', id: 'c1' },
                            { operation: 'update', id: 'c1' },
                            { operation: 'update', id: 'f2' },
                            { operation: 'update', id: '2' },
                        ],
                        {
                            results: [
                                {
                                    status: 'success',
                                    result: {
                                        id: '1',
                                        revision: 2,
                                        record: { id: '1', revision: 2, state: 'open' },
                                        output: 'ok',
                                    },
                                },
                                { status: 'success', result: { id: '2', revision: 4, record: null, output: 'failed' } },
                                { status: 'success', result: { deleted: true } },
                                {
                                    status: 'failed',
                                    id: 'c1',
                                    error: { code: 'FEEDBACK_CONFLICT', message: 'conflict1' },
                                },
                                {
                                    status: 'failed',
                                    id: 'c1',
                                    error: { code: 'FEEDBACK_CONFLICT', message: 'conflict2' },
                                },
                                {
                                    status: 'failed',
                                    id: 'f2',
                                    error: { code: 'FEEDBACK_FORBIDDEN', message: 'denied' },
                                },
                                { status: 'success', result: { id: '2', revision: 5, record: null, output: 'failed' } },
                            ],
                        },
                    )
                    return { res, recordKeys: Object.keys(res.records), origUnchanged: JSON.stringify(orig) === snap }
                }),
            )
            return
        }

        observe(
            'builder',
            outcome(() => {
                if (h.scenario === 'undefined-query') {
                    return serializeBuilderOut(buildFeedbackListQuery())
                }
                if (h.scenario === 'full-array-and-clean') {
                    return serializeBuilderOut(
                        buildFeedbackListQuery({
                            cursor: '  c1  ',
                            limit: 0,
                            filters: [
                                undefined as never,
                                { field: 'emptyArr', value: [] },
                                { field: 'mixedArr', value: ['a', 1] as unknown as string[] },
                                { field: 'nanArr', value: [Number.NaN] },
                                { field: 'badScalar', value: Number.POSITIVE_INFINITY },
                                { field: 'badObj', value: { k: 1 } as never },
                                { field: 'badDate', value: new Date('invalid') },
                                { field: 'state', value: 'open' },
                                { field: 'priority', value: [1, 2], operator: 'in' },
                                { field: 'created', value: new Date(1_700_000_000_000) },
                                { field: 'score', value: 42 },
                                { field: 'active', value: true },
                            ],
                            orderBy: { field: 'createdAt', direction: 'desc' },
                            search: { field: 'title', term: '  %bug_fix\\  ' },
                            count: true,
                        }),
                    )
                }
                if (h.scenario === 'filter-map-in-and-invalid-drop') {
                    return serializeBuilderOut(
                        buildFeedbackListQuery({
                            filters: {
                                unset: undefined,
                                emptyArr: [],
                                badNum: Number.NaN,
                                badDate: new Date('invalid'),
                                tags: ['a', 'b'],
                                closed: null,
                                flag: false,
                                at: new Date(1_700_000_000_000),
                            },
                            count: false,
                        }),
                    )
                }
                return {
                    blank: serializeBuilderOut(
                        buildFeedbackListQuery({
                            cursor: '   ',
                            filters: { onlyBad: Number.NaN },
                            search: { field: 'title', term: ' %_\\ ' },
                        }),
                    ),
                    nullFilters: serializeBuilderOut(buildFeedbackListQuery({ filters: null as never, count: false })),
                    primFilters: serializeBuilderOut(buildFeedbackListQuery({ filters: 123 as never, limit: 3 })),
                }
            }),
        )
    },
    check: traceCheck('client/helpers-submitter-mutate-bulk-query'),
    calibrations: [
        {
            name: 'different in-flight submission must fail with 409 FEEDBACK_SUBMISSION_IN_FLIGHT',
            law: 'client/helpers-submitter-mutate-bulk-query',
            history: { constructed: 'submitter-inflight-409' },
            corrupt: (trace) =>
                replaceAt(trace, 'submitter', (v) =>
                    v && typeof v === 'object' && 'returned' in v
                        ? {
                              returned: {
                                  ...(v.returned as Record<string, unknown>),
                                  diffRes: { hasData: true, data: {}, hasError: true, error: null },
                              },
                          }
                        : v,
                ),
        },
        {
            name: 'buildFeedbackListQuery must strip LIKE wildcards from search.term',
            law: 'client/helpers-submitter-mutate-bulk-query',
            history: { constructed: 'builder-full-array' },
            corrupt: (trace) =>
                replaceAt(trace, 'builder', (v) =>
                    v && typeof v === 'object' && 'returned' in v
                        ? {
                              returned: {
                                  ...(v.returned as Record<string, unknown>),
                                  search: { field: 'title', term: '%bug_fix\\' },
                              },
                          }
                        : v,
                ),
        },
    ],
})

type QueryLifecycleScenario =
    | 'matcher-and-atoms'
    | 'unmounted-delayed-refetch-single-flight'
    | 'unmounted-set-query-and-pagination'
    | 'mounted-microtask-abort-and-remount'
    | 'mounted-immediate-unmount-skips-fetch'
    | 'error-401-clears-data-vs-500-keeps'
    | 'error-fallback-empty-object-and-non-error-throw'
    | 'required-auth-gate-and-pending'
    | 'optional-auth-sessions'
    | 'session-onset-transitions-unmounted'
    | 'session-signal-stale-refetch-ok-and-fail-closed'
    | 'session-signal-without-refetch-and-cursor-reset'
    | 'mounted-feedback-signal-and-session-listen'
    | 'dispose-aborts-and-blocks-actions'
    | 'missing-atoms-and-nonset-session-variants'

type QueryHistory = { readonly scenario: QueryLifecycleScenario }

const QUERY_SCENARIOS: readonly QueryLifecycleScenario[] = [
    'matcher-and-atoms',
    'unmounted-delayed-refetch-single-flight',
    'unmounted-set-query-and-pagination',
    'mounted-microtask-abort-and-remount',
    'mounted-immediate-unmount-skips-fetch',
    'error-401-clears-data-vs-500-keeps',
    'error-fallback-empty-object-and-non-error-throw',
    'required-auth-gate-and-pending',
    'optional-auth-sessions',
    'session-onset-transitions-unmounted',
    'session-signal-stale-refetch-ok-and-fail-closed',
    'session-signal-without-refetch-and-cursor-reset',
    'mounted-feedback-signal-and-session-listen',
    'dispose-aborts-and-blocks-actions',
    'missing-atoms-and-nonset-session-variants',
]

function reachQuery(h: QueryHistory): string[] {
    if (h.scenario === 'matcher-and-atoms') return ['plugin-metadata']
    if (h.scenario.includes('error') || h.scenario.includes('dispose')) return ['query-error-or-dispose']
    if (h.scenario.includes('session') || h.scenario.includes('auth') || h.scenario.includes('missing-atoms'))
        return ['query-session-boundary']
    return ['query-lifecycle']
}

function modelQuery(h: QueryHistory): unknown {
    switch (h.scenario) {
        case 'matcher-and-atoms':
            return {
                id: 'feedback-query',
                hasFeedbackSignal: true,
                initialSignal: false,
                signalName: '$feedbackSignal',
                matchesCreate: true,
                matchesModelTransition: true,
                matchesBulk: true,
                ignoresList: false,
                ignoresOther: false,
            }
        case 'unmounted-delayed-refetch-single-flight':
            return {
                initialState: { data: null, error: null, isPending: true, isRefetching: false, hasRefetch: true },
                sessionRefetchCalls: 0,
                fetchCount: 1,
                method: 'POST',
                body: {
                    model: 'ticket',
                    filters: [{ field: 'state', value: 'open' }],
                    search: { field: 'title', term: 'abc' },
                },
                during1: { data: null, error: null, isPending: true, isRefetching: true, hasRefetch: true },
                after1: {
                    data: { records: [{ id: '1' }], hasMore: false, nextCursor: null },
                    error: null,
                    isPending: false,
                    isRefetching: false,
                    hasRefetch: true,
                },
                fetchCountAfterSecond: 2,
                during2: {
                    data: { records: [{ id: '1' }], hasMore: false, nextCursor: null },
                    error: null,
                    isPending: false,
                    isRefetching: true,
                    hasRefetch: true,
                },
            }
        case 'unmounted-set-query-and-pagination':
            return {
                hasPrevAfterPage1: false,
                hasPrevAfterPage2: true,
                hasPrevAfterPrev: false,
                hasPrevAfterReset: false,
                hasPrevAfterSetQuery: false,
                allPromisesAsync: true,
                cursors: [undefined, 'c2', undefined, 'c3', undefined, 'explicit_c', undefined],
                setQueryNoCursorCleared: true,
                setQueryExplicitCursorKept: 'explicit_c',
            }
        case 'mounted-microtask-abort-and-remount':
            return {
                abortedFirst: true,
                lateStaleKept: true,
                lateOnReqStaysSettled: true,
                epochStaleIgnored: true,
                abortedSecondByThird: true,
                finalData: { records: [{ id: 'third' }], hasMore: false, nextCursor: null },
                afterFinal: {
                    data: { records: [{ id: 'third' }], hasMore: false, nextCursor: null },
                    error: null,
                    isPending: false,
                    isRefetching: false,
                    hasRefetch: true,
                },
                remountSkipsStaleMicrotaskCount: 1,
                remountSignalsDuringLc: 1,
                remountSessionDuringLc: 1,
                syncRefetchCancelsMountCount: 1,
                unmountedOnSetAfterTeardownCleared: true,
                unmountedAfterTeardownCleared: true,
                unmountedOnSetNotStaleSpy: 0,
                postCleanDisposeDoesNotAbort: true,
            }
        case 'mounted-immediate-unmount-skips-fetch':
            return { fetchCount: 0 }
        case 'error-401-clears-data-vs-500-keeps':
            return {
                after500: {
                    data: { records: [{ id: 'ok1' }], hasMore: false, nextCursor: null },
                    error: { code: 'E500', message: 'fail500', status: 500, statusText: 'Err' },
                    isPending: false,
                    isRefetching: false,
                    hasRefetch: true,
                },
                duringRetryError: {
                    data: { records: [{ id: 'ok1' }], hasMore: false, nextCursor: null },
                    error: null,
                    isPending: false,
                    isRefetching: true,
                    hasRefetch: true,
                },
                after401: {
                    data: null,
                    error: { status: 401, message: 'unauth' },
                    isPending: false,
                    isRefetching: false,
                    hasRefetch: true,
                },
                duringAfter401: {
                    data: null,
                    error: null,
                    isPending: true,
                    isRefetching: true,
                    hasRefetch: true,
                },
            }
        case 'error-fallback-empty-object-and-non-error-throw':
            return {
                emptyErr: {
                    data: null,
                    error: { code: 'FEEDBACK_QUERY_FAILED', message: 'Feedback list query failed' },
                    isPending: false,
                    isRefetching: false,
                    hasRefetch: true,
                },
                badFieldTypesErr: {
                    data: null,
                    error: { code: 'FEEDBACK_QUERY_FAILED', message: 'Feedback list query failed' },
                    isPending: false,
                    isRefetching: false,
                    hasRefetch: true,
                },
                thrownStrErr: {
                    data: { records: [{ id: 'keep' }], hasMore: false, nextCursor: null },
                    error: { code: 'FEEDBACK_QUERY_FAILED', message: 'Feedback list query failed' },
                    isPending: false,
                    isRefetching: false,
                    hasRefetch: true,
                },
                thrownErrObj: {
                    data: { records: [{ id: 'keep' }], hasMore: false, nextCursor: null },
                    error: { message: 'boom' },
                    isPending: false,
                    isRefetching: false,
                    hasRefetch: true,
                },
                staleThrowIgnored: true,
            }
        case 'required-auth-gate-and-pending':
            return {
                initialState: { data: null, error: null, isPending: false, isRefetching: false, hasRefetch: true },
                fetchWithoutSession: 0,
                afterPendingTrueImmediate: {
                    data: null,
                    error: null,
                    isPending: false,
                    isRefetching: false,
                    hasRefetch: true,
                },
                mountPendSync: true,
                afterBlockedPendingTrue: {
                    data: null,
                    error: null,
                    isPending: true,
                    isRefetching: false,
                    hasRefetch: true,
                },
                afterBlockedPendingFalse: {
                    data: null,
                    error: null,
                    isPending: false,
                    isRefetching: false,
                    hasRefetch: true,
                },
                signalWhileSignedOutPending: false,
                afterSignedIn: {
                    data: { records: [{ id: 'u1' }], hasMore: false, nextCursor: null },
                    error: null,
                    isPending: false,
                    isRefetching: false,
                    hasRefetch: true,
                },
            }
        case 'optional-auth-sessions':
            return {
                initialState: { data: null, error: null, isPending: true, isRefetching: false, hasRefetch: true },
                fetchCount: 2,
                data: { records: [{ id: 'anon' }], hasMore: false, nextCursor: null },
                afterSignedOutPendingData: { records: [{ id: 'anon' }], hasMore: false, nextCursor: null },
                afterUserSwitch: { data: null, error: null, isPending: true, isRefetching: false, hasRefetch: true },
                afterLogout: { data: null, error: null, isPending: true, isRefetching: false, hasRefetch: true },
                fetchCountAfterPendingToggle: 2,
                pendingStayedTrue: true,
            }
        case 'session-onset-transitions-unmounted':
            return {
                dataAfterPendingSet: { records: [{ id: 'a' }], hasMore: false, nextCursor: null },
                dataAfterRefetchingSet: { records: [{ id: 'a' }], hasMore: false, nextCursor: null },
                dataAfterErrorSet: { records: [{ id: 'a' }], hasMore: false, nextCursor: null },
                sessionIdOnlyReset: true,
                afterUser: { data: null, error: null, isPending: true, isRefetching: false, hasRefetch: true },
                afterLogout: { data: null, error: null, isPending: false, isRefetching: false, hasRefetch: true },
            }
        case 'session-signal-stale-refetch-ok-and-fail-closed':
            return {
                resetOnSignal: { data: null, error: null, isPending: true, isRefetching: false, hasRefetch: true },
                sessionRefetchCallsOnStaleFail: 1,
                afterFailedThrow: { data: null, error: null, isPending: false, isRefetching: false, hasRefetch: true },
                afterErrorField: { data: null, error: null, isPending: false, isRefetching: false, hasRefetch: true },
                dataAfterOkRefresh: { records: [{ id: 'u2' }], hasMore: false, nextCursor: null },
                dataAfterUndefErrorOk: { records: [{ id: 'u2' }], hasMore: false, nextCursor: null },
                onSetClearedStaleRefetchCalls: 0,
                dataAfterOnSetClear: { records: [{ id: 'u2' }], hasMore: false, nextCursor: null },
                getterSessRefetchCount: 1,
                vgDataAfter1: true,
                noAtomSignalRefetchOk: true,
            }
        case 'session-signal-without-refetch-and-cursor-reset':
            return {
                abortedInFlight: true,
                resetState: { data: null, error: null, isPending: true, isRefetching: false, hasRefetch: true },
                cursorsAfterReset: ['init_c', 'c2', 'init_c', 'init_c'],
                fetchesAfterTwoRefetches: 4,
            }
        case 'mounted-feedback-signal-and-session-listen':
            return {
                fetchesAfterMount: 1,
                fetchesAfterFeedbackSignal: 2,
                fetchesAfterSameKeyEmit: 2,
                fetchesAfterSignedInPending: 2,
                fetchesAfterSameKeyRefetching: 2,
                fetchesAfterDiffKeyRefetching: 3,
                fetchesWhileStalePendingOrRefetching: 3,
                sessRefetchWithErrCount: 1,
                sessRefetchAfterCleanCount: 1,
                fetchesAfterSessionErrorCleared: 5,
                fetchesAfterSameUserSignal: 6,
                fetchesAfterLogoutWhileMounted: 6,
                fetchesAfterSignalZeroLc: 1,
                disposedMountedSignalAbortedFetch: 1,
                mountedGetterSessRefetches: 0,
                fetchesAfterPostUnmountEvents: 6,
                signalLcAfterUnmount: 0,
                sessionLcAfterUnmount: 0,
                unsubSessionSetCount: 0,
            }
        case 'dispose-aborts-and-blocks-actions':
            return {
                aborted: true,
                reentrantOnSetPreservedData: { records: [{ id: 'kept' }], hasMore: true, nextCursor: 'c2' },
                unmountedAbortDataKept: true,
                afterDisposeState: {
                    data: { records: [{ id: 'kept' }], hasMore: true, nextCursor: 'c2' },
                    error: null,
                    isPending: false,
                    isRefetching: false,
                    hasRefetch: true,
                },
                afterPostDisposeEventsState: {
                    data: { records: [{ id: 'kept' }], hasMore: true, nextCursor: 'c2' },
                    error: null,
                    isPending: false,
                    isRefetching: false,
                    hasRefetch: true,
                },
                afterPendingDispose: {
                    data: null,
                    error: null,
                    isPending: false,
                    isRefetching: false,
                    hasRefetch: true,
                },
                preDisposedMountPreservedData: true,
                signalLcAfterDispose: 0,
                sessionLcAfterDispose: 0,
                onSetCountAfterDispose: 0,
                hasPrevAfterDispose: false,
                fetchCountAfterBlockedCalls: 2,
                secondDisposeNotifications: 0,
                disposeDuringSessionRefetchCalls: 1,
            }
        case 'missing-atoms-and-nonset-session-variants':
            return {
                noSessionRequiredInitialPending: false,
                noSessionRequiredCanFetch: 0,
                noSessionOptionalFetchCount: 1,
                primitiveSessionInitialPending: false,
                nonFnSetSessionInitialPending: true,
                nonFnSetFetchCount: 1,
                partialCounts: [1, 1, 1, 2],
                getterOnlyOk: true,
                getterMountSyncReset: true,
                getterSignedOutThenInFetched: 1,
            }
        default:
            throw new Error(`Unhandled query scenario: ${String(h.scenario)}`)
    }
}

function createFakeStore(
    initialSession: unknown,
    opts: { getterOnlySession?: boolean; nonFnSet?: boolean; omitSession?: boolean; omitSignal?: boolean } = {},
) {
    const signalAtom = atom(false)
    const sessionDataAtom = atom<unknown>(initialSession)
    const sessionAtom = opts.omitSession
        ? undefined
        : opts.getterOnlySession
          ? {
                get: () => sessionDataAtom.get(),
                listen: sessionDataAtom.listen.bind(sessionDataAtom),
            }
          : opts.nonFnSet
            ? {
                  get: () => sessionDataAtom.get(),
                  listen: sessionDataAtom.listen.bind(sessionDataAtom),
                  set: 'not-a-fn',
              }
            : sessionDataAtom
    const listeners = new Map<string, Set<() => void>>()
    const $store = {
        atoms: {
            ...(opts.omitSignal ? {} : { $feedbackSignal: signalAtom }),
            ...(opts.omitSession ? {} : { session: sessionAtom }),
        },
        notify(signal: string) {
            for (const fn of listeners.get(signal) ?? []) fn()
        },
        listen(signal: string, cb: () => void) {
            let set = listeners.get(signal)
            if (!set) {
                set = new Set()
                listeners.set(signal, set)
            }
            set.add(cb)
            cb()
            return () => {
                set.delete(cb)
            }
        },
    }
    return { signalAtom, sessionDataAtom, sessionAtom, $store }
}

function makeFakeSessionState(
    userId: string | null,
    sessionId = 's1',
    extra: Record<string, unknown> = {},
): Record<string, unknown> {
    if (userId === null) {
        return { data: null, error: null, isPending: false, isRefetching: false, ...extra }
    }
    return {
        data: { user: { id: userId }, session: { id: sessionId } },
        error: null,
        isPending: false,
        isRefetching: false,
        ...extra,
    }
}

oracleProperty({
    id: 'client/query-lifecycle-and-isolation',
    owns: ['packages/better-feedback/src/client-query.ts'],
    law: {
        statement:
            'For every client query lifecycle sequence, feedbackQueryClient scopes queries by (userId, sessionId), runs single-flight unmounted fetches without self-abort, supersedes stale requests safely, maintains pagination cursors, normalizes query errors (clearing data on 401), resets state across session/signal boundaries, and cleans up all effects on dispose.',
        authority: 'packages/better-feedback/src/client-query.ts and test/integration/client-query.test.ts',
        limits: 'Drives Nanostores atoms and deferred $fetch callbacks in memory.',
    },
    histories: {
        arbitrary: fc.record({ scenario: fc.constantFrom(...QUERY_SCENARIOS) }),
        states: ['plugin-metadata', 'query-lifecycle', 'query-error-or-dispose', 'query-session-boundary'],
        runs: 45,
        fixedSeeds: SEEDS,
        constructed: QUERY_SCENARIOS.map((scenario) => ({
            name: scenario,
            enters: reachQuery({ scenario }),
            build: (): QueryHistory => ({ scenario }),
        })),
    },
    reached: reachQuery,
    model: (h): readonly Entry[] => [['query', { returned: modelQuery(h) }]],
    driver: async (h, observe) => {
        const mods = await loadModules(observe)
        if (!mods) return
        const { feedbackQueryClient } = mods.query
        observe(
            'query',
            await settled(async () => {
                const plugin = feedbackQueryClient()
                if (h.scenario === 'matcher-and-atoms') {
                    const atoms = plugin.getAtoms({} as never)
                    const listener = plugin.atomListeners[0]!
                    return {
                        id: plugin.id,
                        hasFeedbackSignal: '$feedbackSignal' in atoms,
                        initialSignal: (atoms.$feedbackSignal as { get: () => unknown }).get(),
                        signalName: listener.signal,
                        matchesCreate: listener.matcher('/feedback/create'),
                        matchesModelTransition: listener.matcher('/feedback/support-ticket/transition'),
                        matchesBulk: listener.matcher('/feedback/bulk'),
                        ignoresList: listener.matcher('/feedback/list'),
                        ignoresOther: listener.matcher('/sign-in/email'),
                    }
                }

                const initial =
                    h.scenario === 'required-auth-gate-and-pending' || h.scenario === 'optional-auth-sessions'
                        ? makeFakeSessionState(null)
                        : makeFakeSessionState('u1', 's1')
                const store = createFakeStore(initial)
                const createdLists: unknown[] = []
                const trackView = <V extends { list: unknown }>(v: V): V => {
                    createdLists.push(v.list)
                    return v
                }

                try {
                    if (h.scenario === 'unmounted-delayed-refetch-single-flight') {
                        let sessionRefetchCalls = 0
                        store.sessionDataAtom.set(
                            Object.assign(makeFakeSessionState('u1', 's1'), {
                                refetch: () => {
                                    sessionRefetchCalls++
                                    return Promise.resolve()
                                },
                            }),
                        )
                        let d = createDeferred<void>()
                        let fetchCount = 0
                        let seenMethod = ''
                        let seenBody: unknown = null
                        const $fetch = async (
                            _url: string,
                            opts: {
                                method: string
                                body: unknown
                                onRequest?: () => void
                                onSuccess?: (ctx: { data: unknown }) => void
                            },
                        ) => {
                            fetchCount++
                            seenMethod = opts.method
                            seenBody = opts.body
                            opts.onRequest?.()
                            await d.promise
                            opts.onSuccess?.({ data: { records: [{ id: '1' }], hasMore: false, nextCursor: null } })
                        }
                        const actions = plugin.getActions($fetch as never, store.$store as never)
                        const view = trackView(
                            actions.feedbackQuery.createListQuery('ticket', {
                                filters: { state: 'open' },
                                search: { field: 'title', term: '%abc_' },
                            }),
                        )
                        const initialState = snapState(view.list.value!)
                        const p1 = view.list.value!.refetch()
                        const during1 = snapState(view.list.value!)
                        d.resolve()
                        await p1
                        const after1 = snapState(view.list.value!)
                        const fetchCountFirst = fetchCount
                        d = createDeferred<void>()
                        const p2 = view.refetch()
                        const during2 = snapState(view.list.value!)
                        d.resolve()
                        await p2
                        return {
                            initialState,
                            sessionRefetchCalls,
                            fetchCount: fetchCountFirst,
                            fetchCountAfterSecond: fetchCount,
                            method: seenMethod,
                            body: seenBody,
                            during1,
                            after1,
                            during2,
                        }
                    }

                    if (h.scenario === 'unmounted-set-query-and-pagination') {
                        const cursors: (string | null | undefined)[] = []
                        let call = 0
                        const $fetch = async (
                            _url: string,
                            opts: {
                                body: { cursor?: string }
                                onRequest?: () => void
                                onSuccess?: (ctx: { data: unknown }) => void
                            },
                        ) => {
                            await Promise.resolve()
                            cursors.push(opts.body.cursor)
                            call++
                            opts.onRequest?.()
                            opts.onSuccess?.({
                                data:
                                    call === 1
                                        ? { records: [{ id: '1' }], hasMore: true, nextCursor: 'c2' }
                                        : call === 2
                                          ? { records: [{ id: '2' }], hasMore: false, nextCursor: null }
                                          : { records: [{ id: String(call) }], hasMore: true, nextCursor: `c${call}` },
                            })
                        }
                        const actions = plugin.getActions($fetch as never, store.$store as never)
                        const view = trackView(actions.feedbackQuery.createListQuery('ticket'))
                        await view.prevPage()
                        await view.nextPage()
                        await view.refetch()
                        const hasPrevAfterPage1 = view.hasPrev
                        const nextOk = await verifyAsync(() => view.nextPage())
                        const hasPrevAfterPage2 = view.hasPrev
                        await view.nextPage()
                        const prevOk = await verifyAsync(() => view.prevPage())
                        const hasPrevAfterPrev = view.hasPrev
                        await view.nextPage()
                        const resetOk = await verifyAsync(() => view.resetPage())
                        const hasPrevAfterReset = view.hasPrev
                        const setQ1Ok = await verifyAsync(() => view.setQuery({ cursor: 'explicit_c' }))
                        const setQueryExplicitCursorKept = cursors.at(-1)
                        await view.setQuery({ limit: 5 })
                        const setQueryNoCursorCleared = cursors.at(-1) === undefined
                        return {
                            hasPrevAfterPage1,
                            hasPrevAfterPage2,
                            hasPrevAfterPrev,
                            hasPrevAfterReset,
                            hasPrevAfterSetQuery: view.hasPrev,
                            allPromisesAsync: nextOk && prevOk && resetOk && setQ1Ok,
                            cursors,
                            setQueryNoCursorCleared,
                            setQueryExplicitCursorKept,
                        }
                    }

                    if (h.scenario === 'mounted-microtask-abort-and-remount') {
                        const defs: {
                            d: Deferred<void>
                            id: string
                            signal: AbortSignal
                            onReq: () => void
                            onErr: (e: unknown) => void
                        }[] = []
                        const fetchPromises: Promise<void>[] = []
                        const $fetch = (
                            _url: string,
                            opts: {
                                signal: AbortSignal
                                onRequest?: () => void
                                onSuccess?: (ctx: { data: unknown }) => void
                                onError?: (ctx: { error: unknown }) => void
                            },
                        ) => {
                            const run = (async () => {
                                const d = createDeferred<void>()
                                const idx = defs.length
                                const id = idx === 0 ? 'first' : idx === 1 ? 'second' : 'third'
                                defs.push({
                                    d,
                                    id,
                                    signal: opts.signal,
                                    onReq: () => opts.onRequest?.(),
                                    onErr: (e) => opts.onError?.({ error: e }),
                                })
                                opts.onRequest?.()
                                await d.promise
                                opts.onSuccess?.({ data: { records: [{ id }], hasMore: false, nextCursor: null } })
                            })()
                            fetchPromises.push(run)
                            return run
                        }
                        const actions = plugin.getActions($fetch as never, store.$store as never)
                        const view = trackView(actions.feedbackQuery.createListQuery('ticket'))
                        const unmount = view.list.listen(noop)
                        let remountSkipsStaleMicrotaskCount = 0
                        let syncRefetchCancelsMountCount = 0
                        let postCleanDisposeDoesNotAbort = false
                        let unmountedOnSetAfterTeardownCleared = false
                        let unmountedAfterTeardownCleared = false
                        try {
                            await Promise.resolve()
                            const p2 = view.refetch()
                            const abortedFirst = defs[0]!.signal.aborted
                            // Stale fetch 0 finishes BEFORE fetch 2 starts so activeController === controller test covers it.
                            defs[0]!.onReq()
                            defs[0]!.onErr({ status: 500, message: 'stale-err' })
                            defs[0]!.d.resolve()
                            await fetchPromises[0]
                            await Promise.resolve()
                            const lateStaleKept = view.list.value!.error === null && view.list.value!.isRefetching
                            const p3 = view.refetch()
                            const abortedSecondByThird = defs[1]!.signal.aborted
                            defs[2]!.d.resolve()
                            defs[1]!.d.resolve()
                            await p2
                            await p3
                            const afterFinal = snapState(view.list.value!)

                            // Late onRequest after settled state is ignored by isStale().
                            let staleReqCb: (() => void) | undefined
                            const dA = createDeferred<void>()
                            let lateCall = 0
                            const actionsLate = plugin.getActions(
                                (async (
                                    _u: string,
                                    opts: { onRequest?: () => void; onSuccess?: (c: { data: unknown }) => void },
                                ) => {
                                    lateCall++
                                    if (lateCall === 1) {
                                        staleReqCb = opts.onRequest
                                        await dA.promise
                                        return
                                    }
                                    opts.onSuccess?.({ data: { records: [], hasMore: false, nextCursor: null } })
                                }) as never,
                                store.$store as never,
                            )
                            const vLate = trackView(actionsLate.feedbackQuery.createListQuery('ticket'))
                            const pA = vLate.refetch()
                            await vLate.refetch()
                            staleReqCb?.()
                            const lateOnReqStaysSettled =
                                !vLate.list.value!.isRefetching && vLate.list.value!.error === null
                            dA.resolve()
                            await pA

                            // Epoch change via $sessionSignal makes in-flight request stale even when revision unchanged.
                            const dEpoch = createDeferred<void>()
                            const sEpoch = createFakeStore(makeFakeSessionState('u1', 's1'))
                            const aEpoch = plugin.getActions(
                                (async (_u: string, opts: { onSuccess?: (c: { data: unknown }) => void }) => {
                                    await dEpoch.promise
                                    opts.onSuccess?.({
                                        data: { records: [{ id: 'stale' }], hasMore: false, nextCursor: null },
                                    })
                                }) as never,
                                sEpoch.$store as never,
                            )
                            const vEpoch = trackView(aEpoch.feedbackQuery.createListQuery('ticket'))
                            const pEpoch = vEpoch.refetch()
                            sEpoch.$store.notify('$sessionSignal')
                            dEpoch.resolve()
                            await pEpoch
                            const epochStaleIgnored = vEpoch.list.value!.data === null

                            // Verify post-completion dispose does not abort completed controller.
                            let cleanSignal!: AbortSignal
                            const cleanActions = plugin.getActions(
                                (async (
                                    _u: string,
                                    o: { signal: AbortSignal; onSuccess?: (c: { data: unknown }) => void },
                                ) => {
                                    cleanSignal = o.signal
                                    o.onSuccess?.({
                                        data: { records: [{ id: 'clean' }], hasMore: false, nextCursor: null },
                                    })
                                }) as never,
                                store.$store as never,
                            )
                            const cleanView = trackView(cleanActions.feedbackQuery.createListQuery('ticket'))
                            await cleanView.refetch()
                            cleanView.dispose()
                            postCleanDisposeDoesNotAbort = !cleanSignal.aborted

                            // Synchronous cleanStores + immediate remount before microtask keeps single fetch and single listeners via !active.
                            const sRemount = createFakeStore(makeFakeSessionState('u1', 's1'))
                            const actionsRemount = plugin.getActions(
                                (async (_u: string, o: { onSuccess?: (c: { data: unknown }) => void }) => {
                                    remountSkipsStaleMicrotaskCount++
                                    o.onSuccess?.({ data: { records: [], hasMore: false, nextCursor: null } })
                                }) as never,
                                sRemount.$store as never,
                            )
                            const vRemount = trackView(actionsRemount.feedbackQuery.createListQuery('ticket'))
                            const uR1 = vRemount.list.listen(noop)
                            cleanStores(vRemount.list as never)
                            const uR2 = vRemount.list.listen(noop)
                            await Promise.resolve()
                            await Promise.resolve()
                            const remountSignalsDuringLc = sRemount.signalAtom.lc
                            const remountSessionDuringLc = sRemount.sessionDataAtom.lc
                            uR1()
                            uR2()

                            // Sync refetch during mount bumps revision before microtask; cleanStores resets mounted=false; onSet clears stale=false.
                            let unmountedOnSetNotStaleSpy = 0
                            const sSync = createFakeStore(makeFakeSessionState('u1', 's1'))
                            const actionsSync = plugin.getActions(
                                (async (_u: string, o: { onSuccess?: (c: { data: unknown }) => void }) => {
                                    syncRefetchCancelsMountCount++
                                    o.onSuccess?.({
                                        data: { records: [{ id: 's' }], hasMore: false, nextCursor: null },
                                    })
                                }) as never,
                                sSync.$store as never,
                            )
                            const vSync = trackView(actionsSync.feedbackQuery.createListQuery('ticket'))
                            const uSync = vSync.list.listen(noop)
                            await vSync.refetch()
                            await Promise.resolve()
                            await Promise.resolve()
                            uSync()
                            cleanStores(vSync.list as never)
                            sSync.sessionDataAtom.set(makeFakeSessionState('u7', 's7'))
                            unmountedOnSetAfterTeardownCleared = vSync.list.value!.data === null
                            sSync.$store.notify('$sessionSignal')
                            sSync.sessionDataAtom.set(
                                Object.assign(makeFakeSessionState('u8', 's8'), {
                                    refetch: () => {
                                        unmountedOnSetNotStaleSpy++
                                        return Promise.resolve()
                                    },
                                }),
                            )
                            unmountedAfterTeardownCleared = vSync.list.value!.data === null
                            await vSync.refetch()

                            return {
                                abortedFirst,
                                lateStaleKept,
                                lateOnReqStaysSettled,
                                epochStaleIgnored,
                                abortedSecondByThird,
                                finalData: view.list.value!.data,
                                afterFinal,
                                remountSkipsStaleMicrotaskCount,
                                remountSignalsDuringLc,
                                remountSessionDuringLc,
                                syncRefetchCancelsMountCount: syncRefetchCancelsMountCount === 2 ? 1 : 99,
                                unmountedOnSetAfterTeardownCleared,
                                unmountedAfterTeardownCleared,
                                unmountedOnSetNotStaleSpy,
                                postCleanDisposeDoesNotAbort,
                            }
                        } finally {
                            unmount()
                        }
                    }

                    if (h.scenario === 'mounted-immediate-unmount-skips-fetch') {
                        let fetchCount = 0
                        const actions = plugin.getActions(
                            (() => {
                                fetchCount++
                                return Promise.resolve()
                            }) as never,
                            store.$store as never,
                        )
                        const view = trackView(actions.feedbackQuery.createListQuery('ticket'))
                        const unsub = view.list.listen(noop)
                        unsub()
                        await Promise.resolve()
                        await Promise.resolve()
                        return { fetchCount }
                    }

                    if (h.scenario === 'error-401-clears-data-vs-500-keeps') {
                        let call = 0
                        let d3!: Deferred<void>
                        let d4!: Deferred<void>
                        const $fetch = async (
                            _url: string,
                            opts: {
                                onRequest?: () => void
                                onSuccess?: (ctx: { data: unknown }) => void
                                onError?: (ctx: { error: unknown }) => void
                            },
                        ) => {
                            call++
                            opts.onRequest?.()
                            if (call === 1) {
                                opts.onSuccess?.({
                                    data: { records: [{ id: 'ok1' }], hasMore: false, nextCursor: null },
                                })
                            } else if (call === 2) {
                                opts.onError?.({
                                    error: { code: 'E500', message: 'fail500', status: 500, statusText: 'Err' },
                                })
                            } else if (call === 3) {
                                d3 = createDeferred<void>()
                                await d3.promise
                                opts.onError?.({ error: { status: 401, message: 'unauth' } })
                            } else {
                                d4 = createDeferred<void>()
                                await d4.promise
                                opts.onSuccess?.({
                                    data: { records: [{ id: 'ok4' }], hasMore: false, nextCursor: null },
                                })
                            }
                        }
                        const actions = plugin.getActions($fetch as never, store.$store as never)
                        const view = trackView(actions.feedbackQuery.createListQuery('ticket'))
                        await view.refetch()
                        await view.refetch()
                        const after500 = snapState(view.list.value!)
                        const p3 = view.refetch()
                        const duringRetryError = snapState(view.list.value!)
                        d3.resolve()
                        await p3
                        const after401 = snapState(view.list.value!)
                        const p4 = view.refetch()
                        const duringAfter401 = snapState(view.list.value!)
                        d4.resolve()
                        await p4
                        return { after500, duringRetryError, after401, duringAfter401 }
                    }

                    if (h.scenario === 'error-fallback-empty-object-and-non-error-throw') {
                        let call = 0
                        const $fetch = (
                            _url: string,
                            opts: {
                                onSuccess?: (ctx: { data: unknown }) => void
                                onError?: (ctx: { error: unknown }) => void
                            },
                        ) => {
                            call++
                            if (call === 1) {
                                opts.onError?.({ error: {} })
                                return Promise.resolve()
                            }
                            if (call === 2) {
                                opts.onError?.({
                                    error: { code: 123, message: 456, status: 'bad', statusText: 789 },
                                })
                                return Promise.resolve()
                            }
                            if (call === 3) {
                                opts.onSuccess?.({
                                    data: { records: [{ id: 'keep' }], hasMore: false, nextCursor: null },
                                })
                                return Promise.resolve()
                            }
                            if (call === 4) return Promise.reject('non-error')
                            return Promise.reject(new Error('boom'))
                        }
                        const actions = plugin.getActions($fetch as never, store.$store as never)
                        const view = trackView(actions.feedbackQuery.createListQuery('ticket'))
                        await view.refetch()
                        const emptyErr = snapState(view.list.value!)
                        await view.refetch()
                        const badFieldTypesErr = snapState(view.list.value!)
                        await view.refetch()
                        await view.refetch()
                        const thrownStrErr = snapState(view.list.value!)
                        await view.refetch()
                        const thrownErrObj = snapState(view.list.value!)

                        // Also ensure stale rejected fetch does not overwrite state after supersede.
                        const dStale = createDeferred<void>()
                        let staleCall = 0
                        const actionsStale = plugin.getActions(
                            (async (_u: string, opts: { onSuccess?: (c: { data: unknown }) => void }) => {
                                staleCall++
                                if (staleCall === 1) {
                                    await dStale.promise
                                    throw new Error('stale-throw')
                                }
                                opts.onSuccess?.({
                                    data: { records: [{ id: 'fresh' }], hasMore: false, nextCursor: null },
                                })
                            }) as never,
                            store.$store as never,
                        )
                        const vStale = trackView(actionsStale.feedbackQuery.createListQuery('ticket'))
                        const p1 = vStale.refetch()
                        await vStale.refetch()
                        dStale.resolve()
                        await p1
                        const staleThrowIgnored = vStale.list.value!.error === null
                        return { emptyErr, badFieldTypesErr, thrownStrErr, thrownErrObj, staleThrowIgnored }
                    }

                    if (h.scenario === 'required-auth-gate-and-pending') {
                        let fetchCalls = 0
                        const $fetch = async (_url: string, opts: { onSuccess?: (ctx: { data: unknown }) => void }) => {
                            fetchCalls++
                            opts.onSuccess?.({ data: { records: [{ id: 'u1' }], hasMore: false, nextCursor: null } })
                        }
                        const actions = plugin.getActions($fetch as never, store.$store as never)
                        const view = trackView(actions.feedbackQuery.createListQuery('ticket'))
                        const initialState = snapState(view.list.value!)
                        await view.refetch()
                        const fetchWithoutSession = fetchCalls
                        store.sessionDataAtom.set({ data: null, error: null, isPending: true })
                        const afterPendingTrueImmediate = snapState(view.list.value!)
                        await view.refetch()
                        const afterBlockedPendingTrue = snapState(view.list.value!)
                        store.sessionDataAtom.set({ data: null, error: null, isPending: false })
                        await view.refetch()
                        const afterBlockedPendingFalse = snapState(view.list.value!)
                        store.$store.notify('$sessionSignal')
                        const signalWhileSignedOutPending = view.list.value!.isPending
                        store.sessionDataAtom.set(makeFakeSessionState('u1'))
                        await view.refetch()

                        // Mounted required view updates isPending synchronously via sessionAtom.listen (kills pendingChanged `!== -> ===`).
                        const sPendM = createFakeStore(makeFakeSessionState(null))
                        const vPendM = trackView(
                            plugin
                                .getActions(makeStaticSuccessFetch('pm') as never, sPendM.$store as never)
                                .feedbackQuery.createListQuery('ticket'),
                        )
                        const uPM = vPendM.list.listen(noop)
                        await Promise.resolve()
                        await Promise.resolve()
                        sPendM.sessionDataAtom.set({ data: null, error: null, isPending: true })
                        const mountPendSync = vPendM.list.value!.isPending
                        uPM()
                        cleanStores(vPendM.list as never)

                        return {
                            initialState,
                            fetchWithoutSession,
                            afterPendingTrueImmediate,
                            mountPendSync,
                            afterBlockedPendingTrue,
                            afterBlockedPendingFalse,
                            signalWhileSignedOutPending,
                            afterSignedIn: snapState(view.list.value!),
                        }
                    }

                    if (h.scenario === 'optional-auth-sessions') {
                        let fetchCount = 0
                        const $fetch = async (_url: string, opts: { onSuccess?: (ctx: { data: unknown }) => void }) => {
                            fetchCount++
                            opts.onSuccess?.({ data: { records: [{ id: 'anon' }], hasMore: false, nextCursor: null } })
                        }
                        const actions = plugin.getActions($fetch as never, store.$store as never)
                        const view = trackView(
                            actions.feedbackQuery.createListQuery('ticket', undefined, { auth: 'optional' }),
                        )
                        const initialState = snapState(view.list.value!)
                        await view.refetch()
                        const data = view.list.value!.data
                        store.sessionDataAtom.set({ data: null, error: null, isPending: true })
                        const afterSignedOutPendingData = view.list.value!.data
                        store.sessionDataAtom.set(makeFakeSessionState('u1', 's1'))
                        const afterUserSwitch = snapState(view.list.value!)
                        await view.refetch()
                        store.sessionDataAtom.set(makeFakeSessionState(null))
                        const afterLogout = snapState(view.list.value!)
                        store.sessionDataAtom.set({ data: null, error: null, isPending: true })
                        store.sessionDataAtom.set({ data: null, error: null, isPending: false })
                        return {
                            initialState,
                            fetchCount,
                            data,
                            afterSignedOutPendingData,
                            afterUserSwitch,
                            afterLogout,
                            fetchCountAfterPendingToggle: fetchCount,
                            pendingStayedTrue: view.list.value!.isPending,
                        }
                    }

                    if (h.scenario === 'session-onset-transitions-unmounted') {
                        const actions = plugin.getActions(makeStaticSuccessFetch('a') as never, store.$store as never)
                        const view = trackView(actions.feedbackQuery.createListQuery('ticket'))
                        await view.refetch()
                        store.sessionDataAtom.set(makeFakeSessionState('u1', 's1', { isPending: true }))
                        const dataAfterPendingSet = view.list.value!.data
                        store.sessionDataAtom.set(makeFakeSessionState('u1', 's1', { isRefetching: true }))
                        const dataAfterRefetchingSet = view.list.value!.data
                        store.sessionDataAtom.set(makeFakeSessionState('u1', 's1', { error: { message: 'e' } }))
                        const dataAfterErrorSet = view.list.value!.data
                        store.sessionDataAtom.set(makeFakeSessionState('u1', 's1b'))
                        const sessionIdOnlyReset = view.list.value!.data === null
                        store.sessionDataAtom.set(makeFakeSessionState('u2', 's2'))
                        const afterUser = snapState(view.list.value!)
                        store.sessionDataAtom.set(makeFakeSessionState(null))
                        const afterLogout = snapState(view.list.value!)
                        return {
                            dataAfterPendingSet,
                            dataAfterRefetchingSet,
                            dataAfterErrorSet,
                            sessionIdOnlyReset,
                            afterUser,
                            afterLogout,
                        }
                    }

                    if (h.scenario === 'session-signal-stale-refetch-ok-and-fail-closed') {
                        let sessionRefetchCalls = 0
                        let mode: 'throw' | 'err' | 'ok' | 'okUndef' = 'throw'
                        store.sessionDataAtom.set(
                            Object.assign(makeFakeSessionState('u1', 's1'), {
                                refetch: async () => {
                                    sessionRefetchCalls++
                                    if (mode === 'throw') throw new Error('sess err')
                                    if (mode === 'err') {
                                        store.sessionDataAtom.set(
                                            makeFakeSessionState('u1', 's1', { error: { message: 'sess-fail' } }),
                                        )
                                        return
                                    }
                                    if (mode === 'ok') {
                                        store.sessionDataAtom.set(makeFakeSessionState('u2', 's2'))
                                        return
                                    }
                                    store.sessionDataAtom.set({
                                        ...makeFakeSessionState('u2', 's2'),
                                        error: undefined,
                                    })
                                },
                            }),
                        )
                        const actions = plugin.getActions(makeStaticSuccessFetch('u2') as never, store.$store as never)
                        const view = trackView(actions.feedbackQuery.createListQuery('ticket'))
                        store.$store.notify('$sessionSignal')
                        const resetOnSignal = snapState(view.list.value!)
                        await view.refetch()
                        const sessionRefetchCallsOnStaleFail = sessionRefetchCalls
                        const afterFailedThrow = snapState(view.list.value!)
                        mode = 'err'
                        await view.refetch()
                        const afterErrorField = snapState(view.list.value!)
                        mode = 'ok'
                        await view.refetch()
                        const dataAfterOkRefresh = view.list.value!.data

                        // Second stale signal with { error: undefined } also clears staleUnmountedSession.
                        mode = 'okUndef'
                        store.$store.notify('$sessionSignal')
                        await view.refetch()
                        const dataAfterUndefErrorOk = view.list.value!.data

                        // Firing $sessionSignal then resolving via session.set (onSet) clears stale without extra session.refetch().
                        const beforeOnSetCalls = sessionRefetchCalls
                        store.$store.notify('$sessionSignal')
                        store.sessionDataAtom.set(makeFakeSessionState('u3', 's3'))
                        await view.refetch()
                        const onSetClearedStaleRefetchCalls = sessionRefetchCalls - beforeOnSetCalls
                        const dataAfterOnSetClear = view.list.value!.data

                        // Getter-only sessionAtom (no onSet) relies strictly on refetch() line 211 to clear staleUnmountedSession.
                        let getterSessRefetchCount = 0
                        const getterRefetchFn = async () => {
                            getterSessRefetchCount++
                            gStore.sessionDataAtom.set(
                                Object.assign(makeFakeSessionState('u2', 's2'), { refetch: getterRefetchFn }),
                            )
                        }
                        const gStore = createFakeStore(
                            Object.assign(makeFakeSessionState('u1', 's1'), { refetch: getterRefetchFn }),
                            { getterOnlySession: true },
                        )
                        const vg = trackView(
                            plugin
                                .getActions(makeStaticSuccessFetch('g') as never, gStore.$store as never)
                                .feedbackQuery.createListQuery('ticket'),
                        )
                        gStore.$store.notify('$sessionSignal')
                        await vg.refetch()
                        const vgDataAfter1 = vg.list.value!.data !== null
                        await vg.refetch()

                        // Missing sessionAtom (snapshot undefined) with $sessionSignal works safely via optional chaining.
                        const nStore = createFakeStore(null, { omitSession: true })
                        const vn = trackView(
                            plugin
                                .getActions(makeStaticSuccessFetch('n') as never, nStore.$store as never)
                                .feedbackQuery.createListQuery('ticket', undefined, { auth: 'optional' }),
                        )
                        nStore.$store.notify('$sessionSignal')
                        await vn.refetch()

                        return {
                            resetOnSignal,
                            sessionRefetchCallsOnStaleFail,
                            afterFailedThrow,
                            afterErrorField,
                            dataAfterOkRefresh,
                            dataAfterUndefErrorOk,
                            onSetClearedStaleRefetchCalls,
                            dataAfterOnSetClear,
                            getterSessRefetchCount,
                            vgDataAfter1,
                            noAtomSignalRefetchOk: vn.list.value!.data !== null,
                        }
                    }

                    if (h.scenario === 'session-signal-without-refetch-and-cursor-reset') {
                        const cursors: (string | undefined)[] = []
                        let call = 0
                        const dSlow = createDeferred<void>()
                        let activeSig!: AbortSignal
                        const $fetch = async (
                            _url: string,
                            opts: {
                                signal: AbortSignal
                                body: { cursor?: string }
                                onRequest?: () => void
                                onSuccess?: (ctx: { data: unknown }) => void
                            },
                        ) => {
                            cursors.push(opts.body.cursor)
                            call++
                            opts.onRequest?.()
                            if (call === 4) {
                                activeSig = opts.signal
                                await dSlow.promise
                                return
                            }
                            opts.onSuccess?.({
                                data: { records: [{ id: String(call) }], hasMore: true, nextCursor: 'c2' },
                            })
                        }
                        const actions = plugin.getActions($fetch as never, store.$store as never)
                        const view = trackView(actions.feedbackQuery.createListQuery('ticket', { cursor: 'init_c' }))
                        await view.refetch()
                        await view.nextPage()
                        store.$store.notify('$sessionSignal')
                        const resetState = snapState(view.list.value!)
                        await view.refetch()
                        // Start a slow fetch, then fire $sessionSignal so resetSessionScope aborts activeController.
                        const pSlow = view.refetch()
                        store.$store.notify('$sessionSignal')
                        const abortedInFlight = activeSig.aborted
                        dSlow.resolve()
                        await pSlow
                        return {
                            abortedInFlight,
                            resetState,
                            cursorsAfterReset: cursors,
                            fetchesAfterTwoRefetches: call,
                        }
                    }

                    if (h.scenario === 'mounted-feedback-signal-and-session-listen') {
                        let fetches = 0
                        let mountedSessRefetch = 0
                        const $fetch = async (_url: string, opts: { onSuccess?: (ctx: { data: unknown }) => void }) => {
                            fetches++
                            opts.onSuccess?.({ data: { records: [{ id: '1' }], hasMore: false, nextCursor: null } })
                        }
                        const actions = plugin.getActions($fetch as never, store.$store as never)
                        const view = trackView(actions.feedbackQuery.createListQuery('ticket'))
                        const unmount = view.list.listen(noop)
                        let fetchesAfterMount = 0
                        let fetchesAfterFeedbackSignal = 0
                        let fetchesAfterSameKeyEmit = 0
                        let fetchesAfterSignedInPending = 0
                        let fetchesAfterSameKeyRefetching = 0
                        let fetchesAfterDiffKeyRefetching = 0
                        let fetchesWhileStalePendingOrRefetching = 0
                        let sessRefetchWithErrCount = 0
                        let sessRefetchAfterCleanCount = 0
                        let fetchesAfterSessionErrorCleared = 0
                        let fetchesAfterSameUserSignal = 0
                        let fetchesAfterLogoutWhileMounted = 0
                        try {
                            await Promise.resolve()
                            await Promise.resolve()
                            fetchesAfterMount = fetches
                            store.signalAtom.set(true)
                            await Promise.resolve()
                            fetchesAfterFeedbackSignal = fetches
                            store.sessionDataAtom.set(makeFakeSessionState('u1', 's1'))
                            await Promise.resolve()
                            fetchesAfterSameKeyEmit = fetches
                            store.sessionDataAtom.set(makeFakeSessionState('u1', 's1', { isPending: true }))
                            await Promise.resolve()
                            fetchesAfterSignedInPending = fetches
                            store.sessionDataAtom.set(makeFakeSessionState('u1', 's1', { isRefetching: true }))
                            await Promise.resolve()
                            fetchesAfterSameKeyRefetching = fetches
                            store.sessionDataAtom.set(makeFakeSessionState('u1b', 's1b', { isRefetching: true }))
                            await Promise.resolve()
                            fetchesAfterDiffKeyRefetching = fetches
                            store.$store.notify('$sessionSignal')
                            store.sessionDataAtom.set({ data: null, error: null, isPending: true })
                            store.sessionDataAtom.set({ ...makeFakeSessionState('u1b', 's1b'), isRefetching: true })
                            await Promise.resolve()
                            fetchesWhileStalePendingOrRefetching = fetches
                            store.sessionDataAtom.set(
                                Object.assign(makeFakeSessionState('u2', 's2', { error: { message: 'e' } }), {
                                    refetch: async () => {
                                        mountedSessRefetch++
                                        store.sessionDataAtom.set(makeFakeSessionState('u2', 's2'))
                                    },
                                }),
                            )
                            await Promise.resolve()
                            await Promise.resolve()
                            sessRefetchWithErrCount = mountedSessRefetch
                            store.$store.notify('$sessionSignal')
                            store.sessionDataAtom.set(
                                Object.assign(
                                    { ...makeFakeSessionState('u3', 's3'), error: undefined },
                                    {
                                        refetch: async () => {
                                            mountedSessRefetch++
                                        },
                                    },
                                ),
                            )
                            await Promise.resolve()
                            await Promise.resolve()
                            sessRefetchAfterCleanCount = mountedSessRefetch
                            fetchesAfterSessionErrorCleared = fetches
                            store.$store.notify('$sessionSignal')
                            store.sessionDataAtom.set(makeFakeSessionState('u3', 's3'))
                            await Promise.resolve()
                            fetchesAfterSameUserSignal = fetches
                            store.sessionDataAtom.set(makeFakeSessionState(null))
                            store.sessionDataAtom.set({ data: null, error: null, isPending: false })
                            store.$store.notify('$sessionSignal')
                            store.sessionDataAtom.set({ data: null, error: { message: 'err' }, isPending: false })
                            store.signalAtom.set(false)
                            await Promise.resolve()
                            fetchesAfterLogoutWhileMounted = fetches
                        } finally {
                            unmount()
                        }
                        cleanStores(view.list as never)
                        const signalLcAfterUnmount = store.signalAtom.lc
                        const sessionLcAfterUnmount = store.sessionDataAtom.lc
                        store.signalAtom.set(false)
                        store.sessionDataAtom.set(makeFakeSessionState('u4', 's4'))
                        await Promise.resolve()
                        view.dispose()

                        // Signed-in signalAtom after unmount with list.lc === 0 (before cleanStores) skips fetch.
                        let zeroLcFetches = 0
                        const sZero = createFakeStore(makeFakeSessionState('u1', 's1'))
                        const vZero = trackView(
                            plugin
                                .getActions(
                                    (async (_u: string, opts: { onSuccess?: (c: { data: unknown }) => void }) => {
                                        zeroLcFetches++
                                        opts.onSuccess?.({ data: { records: [], hasMore: false, nextCursor: null } })
                                    }) as never,
                                    sZero.$store as never,
                                )
                                .feedbackQuery.createListQuery('ticket'),
                        )
                        const uZero = vZero.list.listen(noop)
                        await Promise.resolve()
                        await Promise.resolve()
                        uZero()
                        sZero.signalAtom.set(true)
                        await Promise.resolve()
                        cleanStores(vZero.list as never)

                        // Re-entrant signalAtom inside abort when mounted+disposed+lc>0+canFetch checks `!disposed`.
                        let disposedMountedFetches = 0
                        let sigMountedAbort!: AbortSignal
                        const dAbortSig = createDeferred<void>()
                        const sAbortSig = createFakeStore(makeFakeSessionState('u1', 's1'))
                        const vAbortSig = trackView(
                            plugin
                                .getActions(
                                    (async (_u: string, opts: { signal: AbortSignal; onRequest?: () => void }) => {
                                        disposedMountedFetches++
                                        sigMountedAbort = opts.signal
                                        opts.onRequest?.()
                                        sigMountedAbort.addEventListener('abort', () => {
                                            sAbortSig.signalAtom.set(true)
                                        })
                                        await dAbortSig.promise
                                    }) as never,
                                    sAbortSig.$store as never,
                                )
                                .feedbackQuery.createListQuery('ticket', undefined, { auth: 'optional' }),
                        )
                        const uAbortSig = vAbortSig.list.listen(noop)
                        await Promise.resolve()
                        await Promise.resolve()
                        vAbortSig.dispose()
                        dAbortSig.resolve()
                        await Promise.resolve()
                        uAbortSig()

                        // Mounted getterOnlySession (no onSet) exercises sessionAtom.listen's `if (!hasSessionError())`.
                        let mountedGetterSessRefetches = 0
                        const sGetterMounted = createFakeStore(makeFakeSessionState('u1', 's1'), {
                            getterOnlySession: true,
                        })
                        const vGetterMounted = trackView(
                            plugin
                                .getActions(makeStaticSuccessFetch('gm') as never, sGetterMounted.$store as never)
                                .feedbackQuery.createListQuery('ticket'),
                        )
                        const uGM = vGetterMounted.list.listen(noop)
                        await Promise.resolve()
                        await Promise.resolve()
                        sGetterMounted.$store.notify('$sessionSignal')
                        sGetterMounted.sessionDataAtom.set(
                            Object.assign(
                                { ...makeFakeSessionState('u2', 's2'), error: undefined },
                                {
                                    refetch: async () => {
                                        mountedGetterSessRefetches++
                                    },
                                },
                            ),
                        )
                        await Promise.resolve()
                        await Promise.resolve()
                        uGM()
                        cleanStores(vGetterMounted.list as never)

                        return {
                            fetchesAfterMount,
                            fetchesAfterFeedbackSignal,
                            fetchesAfterSameKeyEmit,
                            fetchesAfterSignedInPending,
                            fetchesAfterSameKeyRefetching,
                            fetchesAfterDiffKeyRefetching,
                            fetchesWhileStalePendingOrRefetching,
                            sessRefetchWithErrCount,
                            sessRefetchAfterCleanCount,
                            fetchesAfterSessionErrorCleared,
                            fetchesAfterSameUserSignal,
                            fetchesAfterLogoutWhileMounted,
                            fetchesAfterSignalZeroLc: zeroLcFetches,
                            disposedMountedSignalAbortedFetch: disposedMountedFetches,
                            mountedGetterSessRefetches,
                            fetchesAfterPostUnmountEvents: fetches,
                            signalLcAfterUnmount,
                            sessionLcAfterUnmount,
                            unsubSessionSetCount:
                                (store.sessionDataAtom as unknown as { events?: Record<number, unknown[]> }).events?.[2]
                                    ?.length ?? 0,
                        }
                    }

                    if (h.scenario === 'dispose-aborts-and-blocks-actions') {
                        let fetches = 0
                        let sig!: AbortSignal
                        let reentrantSetOnAbort = false
                        const d = createDeferred<void>()
                        const $fetch = async (
                            _url: string,
                            opts: {
                                signal: AbortSignal
                                onRequest?: () => void
                                onSuccess?: (c: { data: unknown }) => void
                            },
                        ) => {
                            fetches++
                            sig = opts.signal
                            if (fetches === 1) {
                                opts.onSuccess?.({
                                    data: { records: [{ id: 'kept' }], hasMore: true, nextCursor: 'c2' },
                                })
                                return
                            }
                            opts.onRequest?.()
                            sig.addEventListener('abort', () => {
                                reentrantSetOnAbort = true
                                store.sessionDataAtom.set(makeFakeSessionState('u9', 's9'))
                            })
                            await d.promise
                        }
                        const actions = plugin.getActions($fetch as never, store.$store as never)
                        const view = trackView(actions.feedbackQuery.createListQuery('ticket'))
                        let mountedNotifications = 0
                        const unmount = view.list.listen(() => {
                            mountedNotifications++
                        })
                        try {
                            await Promise.resolve()
                            await Promise.resolve()
                            const p2 = view.refetch()
                            view.dispose()
                            const aborted = sig.aborted && reentrantSetOnAbort
                            const reentrantOnSetPreservedData = view.list.value!.data
                            d.resolve()
                            await p2
                            const afterDisposeState = snapState(view.list.value!)
                            const signalLcAfterDispose = store.signalAtom.lc
                            const sessionLcAfterDispose = store.sessionDataAtom.lc
                            const onSetCountAfterDispose =
                                (store.sessionDataAtom as unknown as { events?: Record<number, unknown[]> }).events?.[2]
                                    ?.length ?? 0

                            await view.nextPage()
                            const hasPrevAfterDispose = view.hasPrev
                            store.$store.notify('$sessionSignal')
                            store.signalAtom.set(true)
                            store.sessionDataAtom.set(makeFakeSessionState('u10', 's10'))
                            const afterPostDisposeEventsState = snapState(view.list.value!)
                            const postDisposeListen = view.list.listen(noop)
                            postDisposeListen()
                            await view.refetch()
                            await view.setQuery({ limit: 1 })
                            await view.prevPage()
                            await view.resetPage()
                            const beforeSecondDispose = mountedNotifications
                            view.dispose()
                            const secondDisposeNotifications = mountedNotifications - beforeSecondDispose

                            // Unmounted re-entrant onSet on abort exercises `if (disposed) return` inside onSet (mounted===false).
                            const dUnmAbort = createDeferred<void>()
                            const sUnmAbort = createFakeStore(makeFakeSessionState('u1', 's1'))
                            let unmCall = 0
                            const vUnmAbort = trackView(
                                plugin
                                    .getActions(
                                        (async (
                                            _u: string,
                                            opts: {
                                                signal: AbortSignal
                                                onSuccess?: (c: { data: unknown }) => void
                                            },
                                        ) => {
                                            unmCall++
                                            if (unmCall === 1) {
                                                opts.onSuccess?.({
                                                    data: { records: [{ id: 'u1' }], hasMore: false, nextCursor: null },
                                                })
                                                return
                                            }
                                            opts.signal.addEventListener('abort', () => {
                                                sUnmAbort.sessionDataAtom.set(makeFakeSessionState('u9', 's9'))
                                            })
                                            await dUnmAbort.promise
                                        }) as never,
                                        sUnmAbort.$store as never,
                                    )
                                    .feedbackQuery.createListQuery('ticket'),
                            )
                            await vUnmAbort.refetch()
                            const pUnm2 = vUnmAbort.refetch()
                            vUnmAbort.dispose()
                            const unmountedAbortDataKept = vUnmAbort.list.value!.data !== null
                            dUnmAbort.resolve()
                            await pUnm2

                            // Dispose while data===null and isPending===true must flip isPending -> false.
                            const dPend = createDeferred<void>()
                            const vPendingDispose = trackView(
                                plugin
                                    .getActions(
                                        (async (_u: string, opts: { onRequest?: () => void }) => {
                                            opts.onRequest?.()
                                            await dPend.promise
                                        }) as never,
                                        store.$store as never,
                                    )
                                    .feedbackQuery.createListQuery('ticket'),
                            )
                            const pPend = vPendingDispose.refetch()
                            vPendingDispose.dispose()
                            dPend.resolve()
                            await pPend
                            const afterPendingDispose = snapState(vPendingDispose.list.value!)

                            // Disposing BEFORE any mount preserves fetched data on mount even after getterOnly session shift.
                            const gPre = createFakeStore(makeFakeSessionState('u1', 's1'), { getterOnlySession: true })
                            const vPreDisposed = trackView(
                                plugin
                                    .getActions(makeStaticSuccessFetch('pre') as never, gPre.$store as never)
                                    .feedbackQuery.createListQuery('ticket'),
                            )
                            await vPreDisposed.refetch()
                            vPreDisposed.dispose()
                            gPre.sessionDataAtom.set(makeFakeSessionState('u2', 's2'))
                            const uPre = vPreDisposed.list.listen(noop)
                            const preDisposedMountPreservedData = vPreDisposed.list.value!.data !== null
                            await Promise.resolve()
                            await Promise.resolve()
                            uPre()

                            // Dispose while currentSession.refetch() is pending AND call refetch() while disposed+stale.
                            let sessRefetches = 0
                            const dSess = createDeferred<void>()
                            const s2 = createFakeStore(
                                Object.assign(makeFakeSessionState('u1', 's1'), {
                                    refetch: () => {
                                        sessRefetches++
                                        return dSess.promise
                                    },
                                }),
                            )
                            let fetch2 = 0
                            const a2 = plugin.getActions(
                                (() => {
                                    fetch2++
                                    return Promise.resolve()
                                }) as never,
                                s2.$store as never,
                            )
                            const v2 = trackView(a2.feedbackQuery.createListQuery('ticket'))
                            s2.$store.notify('$sessionSignal')
                            const pSess = v2.refetch()
                            v2.dispose()
                            await v2.refetch()
                            dSess.resolve()
                            await pSess
                            return {
                                aborted,
                                reentrantOnSetPreservedData,
                                unmountedAbortDataKept,
                                afterDisposeState,
                                afterPostDisposeEventsState,
                                afterPendingDispose,
                                preDisposedMountPreservedData,
                                signalLcAfterDispose,
                                sessionLcAfterDispose,
                                onSetCountAfterDispose,
                                hasPrevAfterDispose,
                                fetchCountAfterBlockedCalls: fetches + fetch2,
                                secondDisposeNotifications,
                                disposeDuringSessionRefetchCalls: sessRefetches,
                            }
                        } finally {
                            unmount()
                        }
                    }

                    // 'missing-atoms-and-nonset-session-variants'
                    const storeMissing = createFakeStore(null, { omitSession: true, omitSignal: true })
                    let missingCount = 0
                    const aMissing = plugin.getActions(
                        (async (_u: string, opts: { onSuccess?: (c: { data: unknown }) => void }) => {
                            missingCount++
                            opts.onSuccess?.({ data: { records: [], hasMore: false, nextCursor: null } })
                        }) as never,
                        storeMissing.$store as never,
                    )
                    const vReqMissing = trackView(aMissing.feedbackQuery.createListQuery('ticket'))
                    const noSessionRequiredInitialPending = vReqMissing.list.value!.isPending
                    await vReqMissing.refetch()
                    const noSessionRequiredCanFetch = missingCount
                    const vOptMissing = trackView(
                        aMissing.feedbackQuery.createListQuery('ticket', undefined, { auth: 'optional' }),
                    )
                    const uOpt = vOptMissing.list.listen(noop)
                    await Promise.resolve()
                    await Promise.resolve()
                    uOpt()
                    const noSessionOptionalFetchCount = missingCount

                    const storePrim = createFakeStore('primitive-session')
                    const vPrim = trackView(
                        plugin
                            .getActions(makeStaticSuccessFetch('p') as never, storePrim.$store as never)
                            .feedbackQuery.createListQuery('ticket'),
                    )
                    const primitiveSessionInitialPending = vPrim.list.value!.isPending

                    const storeNonFnSet = createFakeStore(makeFakeSessionState('u1', 's1'), { nonFnSet: true })
                    let nonFnSetFetchCount = 0
                    const aNonFn = plugin.getActions(
                        (async (_u: string, opts: { onSuccess?: (c: { data: unknown }) => void }) => {
                            nonFnSetFetchCount++
                            opts.onSuccess?.({ data: { records: [], hasMore: false, nextCursor: null } })
                        }) as never,
                        storeNonFnSet.$store as never,
                    )
                    const vNonFn = trackView(aNonFn.feedbackQuery.createListQuery('ticket'))
                    const nonFnSetSessionInitialPending = vNonFn.list.value!.isPending
                    await vNonFn.refetch()

                    const storePartial = createFakeStore({ data: { user: { id: 123 }, session: { id: 456 } } })
                    let partialSessionFetchCount = 0
                    const aPartial = plugin.getActions(
                        (async (_u: string, opts: { onSuccess?: (c: { data: unknown }) => void }) => {
                            partialSessionFetchCount++
                            opts.onSuccess?.({ data: { records: [], hasMore: false, nextCursor: null } })
                        }) as never,
                        storePartial.$store as never,
                    )
                    const vPartial = trackView(aPartial.feedbackQuery.createListQuery('ticket'))
                    const uPartial = vPartial.list.listen(noop)
                    await Promise.resolve()
                    await Promise.resolve()
                    const c1 = partialSessionFetchCount
                    storePartial.sessionDataAtom.set({ data: { user: null, session: null } })
                    await Promise.resolve()
                    const c2 = partialSessionFetchCount
                    storePartial.sessionDataAtom.set({ data: { user: 'bad', session: 'bad' } })
                    await Promise.resolve()
                    const c3 = partialSessionFetchCount
                    storePartial.sessionDataAtom.set({ data: { user: { id: 'u1' }, session: null } })
                    await Promise.resolve()
                    const c4 = partialSessionFetchCount
                    uPartial()

                    const storeGetter = createFakeStore(makeFakeSessionState('u1', 's1'), { getterOnlySession: true })
                    const vGetter = trackView(
                        plugin
                            .getActions(makeStaticSuccessFetch('g1') as never, storeGetter.$store as never)
                            .feedbackQuery.createListQuery('ticket'),
                    )
                    await vGetter.refetch()
                    const getterOnlyOk = vGetter.list.value!.data !== null
                    storeGetter.sessionDataAtom.set(makeFakeSessionState('u2', 's2'))
                    const uG = vGetter.list.listen(noop)
                    const getterMountSyncReset = vGetter.list.value!.data === null
                    await Promise.resolve()
                    await Promise.resolve()
                    uG()

                    const storeGetterOut = createFakeStore(makeFakeSessionState(null), { getterOnlySession: true })
                    let getterSignedOutThenInFetched = 0
                    const vGetterOut = trackView(
                        plugin
                            .getActions(
                                (async (_u: string, opts: { onSuccess?: (c: { data: unknown }) => void }) => {
                                    getterSignedOutThenInFetched++
                                    opts.onSuccess?.({ data: { records: [], hasMore: false, nextCursor: null } })
                                }) as never,
                                storeGetterOut.$store as never,
                            )
                            .feedbackQuery.createListQuery('ticket'),
                    )
                    await vGetterOut.refetch()
                    storeGetterOut.sessionDataAtom.set(makeFakeSessionState('u1', 's1'))
                    await vGetterOut.refetch()

                    return {
                        noSessionRequiredInitialPending,
                        noSessionRequiredCanFetch,
                        noSessionOptionalFetchCount,
                        primitiveSessionInitialPending,
                        nonFnSetSessionInitialPending,
                        nonFnSetFetchCount,
                        partialCounts: [c1, c2, c3, c4],
                        getterOnlyOk,
                        getterMountSyncReset,
                        getterSignedOutThenInFetched,
                    }
                } finally {
                    for (const l of createdLists) cleanStores(l as never)
                }
            }),
        )
    },
    check: traceCheck('client/query-lifecycle-and-isolation'),
    calibrations: [
        {
            name: 'unmounted delayed refetch must complete in a single request without self-abort',
            law: 'client/query-lifecycle-and-isolation',
            history: { constructed: 'unmounted-delayed-refetch-single-flight' },
            corrupt: (trace) =>
                replaceAt(trace, 'query', (v) =>
                    v && typeof v === 'object' && 'returned' in v
                        ? { returned: { ...(v.returned as Record<string, unknown>), fetchCount: 2 } }
                        : v,
                ),
        },
        {
            name: '$sessionSignal transition must reset cached list state before re-fetching',
            law: 'client/query-lifecycle-and-isolation',
            history: { constructed: 'session-signal-stale-refetch-ok-and-fail-closed' },
            corrupt: (trace) =>
                replaceAt(trace, 'query', (v) =>
                    v && typeof v === 'object' && 'returned' in v
                        ? {
                              returned: {
                                  ...(v.returned as Record<string, unknown>),
                                  resetOnSignal: {
                                      data: { records: [] },
                                      error: null,
                                      isPending: false,
                                      isRefetching: false,
                                      hasRefetch: true,
                                  },
                              },
                          }
                        : v,
                ),
        },
    ],
})
