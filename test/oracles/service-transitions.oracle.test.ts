/*
This oracle owns service orchestration (`packages/better-feedback/src/service.ts`): config and limit checks,
per-user and scoped anonymous rate limiting, event isolation, default-deny authorization, declarative list
scopes, idempotent `create` flows and unique-constraint race recovery, atomic revision-conditional mutations,
no-op skips, before/after hook ordering and failure isolation, and serializer-failure degradation.

```ts
const service = createService(options)
const created = await service.create(adapter, actor, body, managed, logger)
const updated = await service.mutate(adapter, actor, 'transition', { model, id, revision, state }, managed, logger)
```

Why naive endpoint or CRUD wrappers break here: access policies and hooks must see isolated clones so mutations
do not leak across callbacks, anonymous rate limits must share a single scope evaluation with idempotency when
configured together, unique-constraint insert races must recover idempotently without skipping auth or leaking
row data, no-op transitions and unchanged updates must preserve revisions and skip hooks, and post-persistence
hook or output serializer errors must never revoke an already accepted write.

The laws.
1. `service/config-limits-and-rate-limit`: `createService` validates limit bounds, list allowlists, and
   `rateLimitScope` up front; `create` enforces per-user and bounded anonymous scoped sliding-60s rate limits
   with lazy eviction past 10,000 entries and bypasses rate limiting when `managed = true` or `createsPerMinute: false`.
2. `service/create-idempotency-and-hooks`: `create` isolates events, enforces default-deny policies, binds
   idempotency tokens and submitted-content fingerprints, validates deferred omitted fields on conflict, gates
   replays via `replay` policy and `guard`, runs `resolve`, size, and model validations, recovers unique-key
   races safely, preserves hook ordering, isolates after-hook errors, and degrades output serialization errors to
   `output: 'failed', record: null`.
3. `service/read-list-and-mutations`: `read` and `list` enforce record availability, authorization, bounded
   declarative `AND` scopes, and hook lifecycles; `update`, `transition`, and `delete` enforce valid states,
   atomic revision-conditional writes (`incrementOne`/`consumeOne`), no-op short-circuits, hook lifecycle
   ordering/failure isolation, and `409 FEEDBACK_CONFLICT` on concurrent revision races.

How the oracle knows.
Independent model checks drive the compiled `service.ts` over `createMemoryDb` with deterministic clock control,
unique-constraint/race/failure injection hooks, and test logger capture, asserting every trace observation.

Limits.
End-to-end HTTP routing, Zod body validation, Better Auth sessions, and server-only `maintain` exposure are
verified in `plugin-endpoints.oracle.test.ts`.
*/
import type { DBAdapter, Where } from '@better-auth/core/db/adapter'
import { oracleProperty } from '@tanstack/oracles'
import { APIError } from 'better-auth/api'

import type {
    FeedbackField,
    FeedbackModel,
    FeedbackModels,
    FeedbackOptions,
    FeedbackSession,
} from '../../packages/better-feedback/src/types'
import {
    createMemoryDb,
    createTestLogger,
    errorClass,
    fc,
    outcome,
    replaceAt,
    SEEDS,
    settled,
    toOutcome,
    traceCheck,
    weighted,
    type Arbitrary,
    type Entry,
    type Observe,
} from './support'

type ServiceModule = typeof import('../../packages/better-feedback/src/service')
type FeedbackService = ReturnType<ServiceModule['createService']>

function createTrackingMapClass(onDelete: (key: unknown) => void): MapConstructor {
    const OriginalMap = globalThis.Map
    return class TrackingMap<K, V> extends OriginalMap<K, V> {
        override delete(key: K): boolean {
            onDelete(key)
            return super.delete(key)
        }
    }
}

async function loadServiceModule(observe: Observe): Promise<ServiceModule | undefined> {
    try {
        return await import('../../packages/better-feedback/src/service')
    } catch (error) {
        observe('module load', { threw: errorClass(error) })
        return undefined
    }
}

async function settledCode(run: () => Promise<unknown>): Promise<Record<string, unknown>> {
    const res = await settled(run)
    if ('returned' in res) return { returned: res.returned }
    return res
}

async function settledStatus(run: () => Promise<unknown>): Promise<number | undefined> {
    const res = await settled(run)
    return 'statusCode' in res ? res.statusCode : undefined
}

function outcomeResult(run: () => unknown): Record<string, unknown> {
    const res = outcome(run)
    if ('returned' in res) return { returned: res.returned }
    return res
}

function safeCreateService<M extends FeedbackModels>(
    svcMod: ServiceModule,
    options: FeedbackOptions<M>,
    observe: Observe,
    checkpoint: string,
) {
    try {
        return svcMod.createService(options)
    } catch (error) {
        observe(checkpoint, toOutcome(error))
        return undefined
    }
}

async function tryRun<T>(run: () => Promise<T>, observe: Observe, checkpoint: string): Promise<T | undefined> {
    try {
        return await run()
    } catch (error) {
        observe(checkpoint, toOutcome(error))
        return undefined
    }
}

function unwrapCreate(res: Awaited<ReturnType<FeedbackService['create']>>) {
    if (res.replayed) throw new Error('Expected fresh create result')
    return res
}

function unwrapMutate(res: Awaited<ReturnType<FeedbackService['mutate']>>) {
    if ('deleted' in res) throw new Error('Expected update/transition result')
    return res
}

function createHeaderSpy(headers: Headers) {
    let reads = 0
    const proxy = new Proxy(headers, {
        get(target, prop) {
            if (prop === Symbol.iterator) reads += 1
            const val = Reflect.get(target, prop, target)
            return typeof val === 'function' ? val.bind(target) : val
        },
    })
    return { headers: proxy, reads: () => reads }
}

async function withFakeNow<T>(
    initialMs: number,
    run: (clock: {
        readonly get: () => number
        readonly set: (ms: number) => void
        readonly advance: (ms: number) => void
    }) => Promise<T>,
): Promise<T> {
    let now = initialMs
    const realNow = Date.now
    Date.now = () => now
    try {
        return await run({
            get: () => now,
            set: (ms: number) => {
                now = ms
            },
            advance: (deltaMs: number) => {
                now += deltaMs
            },
        })
    } finally {
        Date.now = realNow
    }
}

function makeUserSession(id: string): FeedbackSession {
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

function makeActor(userId: string | null, headersInit: Record<string, string> = {}) {
    return {
        session: userId ? makeUserSession(userId) : null,
        headers: new Headers(headersInit),
    }
}

const VALID_KEY_1 = 'valid_submission_key_0001'
const VALID_KEY_2 = 'valid_submission_key_0002'

type ConfigScenario = 'config-validation' | 'limits-validation' | 'rate-limit-windows' | 'rate-limit-sweep'

const configScenarios: readonly ConfigScenario[] = [
    'config-validation',
    'limits-validation',
    'rate-limit-windows',
    'rate-limit-sweep',
]

interface ConfigHistory {
    readonly scenario: ConfigScenario
    readonly createsPerMinute: number
    readonly elapsedMs: number
}

const configHistoryArb: Arbitrary<ConfigHistory> = fc.record({
    scenario: weighted(
        [15, fc.constant('rate-limit-windows' as const)],
        [1, fc.constantFrom<ConfigScenario>('config-validation', 'limits-validation', 'rate-limit-sweep')],
    ),
    createsPerMinute: fc.constantFrom(1, 2, 3),
    elapsedMs: fc.constantFrom(0, 59_999, 60_000),
})

function buildConfigModel(history: ConfigHistory): Entry[] {
    switch (history.scenario) {
        case 'config-validation':
            return [
                ['badRateLimitScope', { threw: 'Error', message: 'Unsupported feedback rateLimitScope configuration' }],
                ['badListPropagates', { threw: 'Error', message: 'Invalid feedback list field allowlist' }],
                ['defaultMaxBulk', 50],
                ['customMaxBulk', 100],
                [
                    'maxPage1001Rejected',
                    { threw: 'Error', message: 'Feedback page/bulk limits exceed supported bounds' },
                ],
                [
                    'maxBulk101Rejected',
                    { threw: 'Error', message: 'Feedback page/bulk limits exceed supported bounds' },
                ],
                ['maxPage1000AndMaxBulk100Ok', { maxBulk: 100 }],
                [
                    'defaultCreatesPerMinute60',
                    { sixtyOk: true, sixtyFirstStatus: 429, sixtyFirstCode: 'FEEDBACK_RATE_LIMIT' },
                ],
                ['defaultMaxPage100AndMaxBytes16384', { page101Code: 'FEEDBACK_LIMIT', oversizeCode: 'FEEDBACK_SIZE' }],
                ['unlimitedCreatesPerMinuteFalse', { fiveOk: true }],
            ]

        case 'limits-validation': {
            const posIntErr = { threw: 'Error', message: 'Feedback limits must be positive integers' }
            const modelErr = {
                threw: 'APIError',
                statusCode: 400,
                code: 'FEEDBACK_MODEL',
                message: 'Unknown feedback model',
            }
            return [
                ['maxBytesZero', posIntErr],
                ['maxBytesNeg', posIntErr],
                ['maxBytesFloat', posIntErr],
                ['maxPageZero', posIntErr],
                ['maxBulkZero', posIntErr],
                ['createsPerMinuteZero', posIntErr],
                ['createsPerMinuteNeg', posIntErr],
                ['createsPerMinuteFloat', posIntErr],
                ['unknownModelCreate', modelErr],
                ['unknownModelRead', modelErr],
                ['unknownModelList', modelErr],
                ['unknownModelMutate', modelErr],
                ['protoKeyModelRejected', modelErr],
            ]
        }

        case 'rate-limit-windows': {
            const afterWindowAllowed = history.elapsedMs >= 60_000
            return [
                [
                    'userLimitEnforced',
                    {
                        acceptedCount: history.createsPerMinute,
                        extraStatus: 429,
                        secondUserOk: true,
                        rateScopeSkippedForUser: true,
                    },
                ],
                [
                    'sharedAnonAndIdempotencyResolverRunsOnce',
                    {
                        idempotencyResolverCalls: 2,
                        rateResolverCalls: 0,
                        headerMutatedOuter: false,
                        secondOkSameScopeBlocked: 429,
                    },
                ],
                [
                    'distinctModelRateResolverWins',
                    {
                        defRateCalls: 1,
                        defRateModel: 'ticket',
                        defRateHeaderSeen: 'ok',
                        idempotencyCalls: 1,
                        optionsRateCalls: 0,
                        headerMutatedOuter: false,
                    },
                ],
                [
                    'invalidAnd512RateScopes',
                    {
                        emptyFellBackToAnon: true,
                        nonStringFellBackToAnon: true,
                        len513FellBackToAnon: true,
                        len512Isolated: true,
                    },
                ],
                ['optionsRateLimitScopeFallback', { optRateCalls: 1, crossModelIsolated: true }],
                ['managedBypassesRateLimit', { managedCount: history.createsPerMinute + 2 }],
                ['windowElapsedBehavior', { beforeResetStatus: 429, atElapsedOk: afterWindowAllowed }],
            ]
        }

        case 'rate-limit-sweep':
            return [
                [
                    'sweepAt10001EvictsExpiredPreservesActive',
                    {
                        createdBatch: 10_001,
                        deletedAt10000: 0,
                        deletedAt10001: 10_000,
                        staleResetOk: true,
                        activeStillBlockedStatus: 429,
                    },
                ],
            ]

        default:
            throw new Error(`Unhandled config scenario: ${String(history.scenario)}`)
    }
}

function makeSimpleModel(extra: Partial<FeedbackModel> = {}): FeedbackModel {
    return {
        states: {
            open: { default: true },
            closed: {},
        },
        fields: {
            title: { type: 'string' },
        },
        access: {
            create: () => true,
            read: () => true,
            update: () => true,
            transition: () => true,
            delete: () => true,
            list: () => ({ where: [] }),
        },
        ...extra,
    }
}

async function driveConfigValidation(svcMod: ServiceModule, observe: Observe): Promise<void> {
    observe(
        'badRateLimitScope',
        outcomeResult(() =>
            svcMod.createService({
                models: { ticket: makeSimpleModel() },
                rateLimitScope: 'invalid' as never,
            }),
        ),
    )
    observe(
        'badListPropagates',
        outcomeResult(() =>
            svcMod.createService({
                models: { ticket: makeSimpleModel({ list: { orderBy: ['title', 'title'] } }) },
            }),
        ),
    )

    const defaultSvc = safeCreateService(
        svcMod,
        { models: { ticket: makeSimpleModel({ idempotency: false }) } },
        observe,
        'defaultMaxBulk',
    )
    if (!defaultSvc) return
    observe('defaultMaxBulk', defaultSvc.maxBulk)

    const customSvc = safeCreateService(
        svcMod,
        { limits: { maxBulk: 100, maxPage: 1000 }, models: { ticket: makeSimpleModel({ idempotency: false }) } },
        observe,
        'customMaxBulk',
    )
    if (!customSvc) return
    observe('customMaxBulk', customSvc.maxBulk)

    observe(
        'maxPage1001Rejected',
        outcomeResult(() =>
            svcMod.createService({
                limits: { maxPage: 1001 },
                models: { ticket: makeSimpleModel() },
            }),
        ),
    )
    observe(
        'maxBulk101Rejected',
        outcomeResult(() =>
            svcMod.createService({
                limits: { maxBulk: 101 },
                models: { ticket: makeSimpleModel() },
            }),
        ),
    )
    const boundarySvcRes = outcomeResult(() => ({
        maxBulk: svcMod.createService({
            limits: { maxPage: 1000, maxBulk: 100, maxBytes: 1, createsPerMinute: 1 },
            models: { ticket: makeSimpleModel() },
        }).maxBulk,
    }))
    observe('maxPage1000AndMaxBulk100Ok', 'returned' in boundarySvcRes ? boundarySvcRes.returned : boundarySvcRes)

    await withFakeNow(1_700_000_000_000, async () => {
        const db = createMemoryDb()
        let sixtyOk = true
        for (let i = 0; i < 60; i += 1) {
            const res = await settled(() =>
                defaultSvc.create(db.adapter, makeActor('user1'), { model: 'ticket', data: { title: `t${i}` } }),
            )
            if (!('returned' in res)) sixtyOk = false
        }
        const sixtyFirst = await settled(() =>
            defaultSvc.create(db.adapter, makeActor('user1'), { model: 'ticket', data: { title: 't60' } }),
        )
        observe('defaultCreatesPerMinute60', {
            sixtyOk,
            sixtyFirstStatus: 'statusCode' in sixtyFirst ? sixtyFirst.statusCode : undefined,
            sixtyFirstCode: 'code' in sixtyFirst ? sixtyFirst.code : undefined,
        })

        const p101 = await settled(() =>
            defaultSvc.list(db.adapter, makeActor('user1'), { model: 'ticket', limit: 101 }),
        )
        const oversize = await settled(() =>
            defaultSvc.create(db.adapter, makeActor('user2'), {
                model: 'ticket',
                data: { title: 'a'.repeat(16_400) },
            }),
        )
        observe('defaultMaxPage100AndMaxBytes16384', {
            page101Code: 'code' in p101 ? p101.code : undefined,
            oversizeCode: 'code' in oversize ? oversize.code : undefined,
        })
    })

    const unlimitedSvc = safeCreateService(
        svcMod,
        { limits: { createsPerMinute: false }, models: { ticket: makeSimpleModel({ idempotency: false }) } },
        observe,
        'unlimitedCreatesPerMinuteFalse',
    )
    if (!unlimitedSvc) return
    const dbUnlimited = createMemoryDb()
    let fiveOk = true
    for (let i = 0; i < 5; i += 1) {
        const res = await settled(() =>
            unlimitedSvc.create(dbUnlimited.adapter, makeActor(null), { model: 'ticket', data: { title: `u${i}` } }),
        )
        if (!('returned' in res)) fiveOk = false
    }
    observe('unlimitedCreatesPerMinuteFalse', { fiveOk })
}

async function driveLimitsValidation(svcMod: ServiceModule, observe: Observe): Promise<void> {
    const models = { ticket: makeSimpleModel({ idempotency: false }) }
    observe(
        'maxBytesZero',
        outcomeResult(() => svcMod.createService({ limits: { maxBytes: 0 }, models })),
    )
    observe(
        'maxBytesNeg',
        outcomeResult(() => svcMod.createService({ limits: { maxBytes: -1 }, models })),
    )
    observe(
        'maxBytesFloat',
        outcomeResult(() => svcMod.createService({ limits: { maxBytes: 1.5 }, models })),
    )
    observe(
        'maxPageZero',
        outcomeResult(() => svcMod.createService({ limits: { maxPage: 0 }, models })),
    )
    observe(
        'maxBulkZero',
        outcomeResult(() => svcMod.createService({ limits: { maxBulk: 0 }, models })),
    )
    observe(
        'createsPerMinuteZero',
        outcomeResult(() => svcMod.createService({ limits: { createsPerMinute: 0 }, models })),
    )
    observe(
        'createsPerMinuteNeg',
        outcomeResult(() => svcMod.createService({ limits: { createsPerMinute: -1 }, models })),
    )
    observe(
        'createsPerMinuteFloat',
        outcomeResult(() => svcMod.createService({ limits: { createsPerMinute: 1.5 }, models })),
    )

    const svc = safeCreateService(svcMod, { models }, observe, 'unknownModelCreate')
    if (!svc) return
    const db = createMemoryDb()
    const actor = makeActor('u1')
    observe(
        'unknownModelCreate',
        await settledCode(() => svc.create(db.adapter, actor, { model: 'missing', data: { title: 'x' } })),
    )
    observe('unknownModelRead', await settledCode(() => svc.read(db.adapter, actor, { model: 'missing', id: '1' })))
    observe('unknownModelList', await settledCode(() => svc.list(db.adapter, actor, { model: 'missing' })))
    observe(
        'unknownModelMutate',
        await settledCode(() =>
            svc.mutate(db.adapter, actor, 'update', { model: 'missing', id: '1', revision: 0, data: {} }),
        ),
    )
    observe(
        'protoKeyModelRejected',
        await settledCode(() => svc.read(db.adapter, actor, { model: 'toString', id: '1' })),
    )
}

async function driveRateLimitWindows(svcMod: ServiceModule, history: ConfigHistory, observe: Observe): Promise<void> {
    await withFakeNow(1_700_000_000_000, async (clock) => {
        const db = createMemoryDb({ enforceUniqueSubmissionToken: true })
        let userRateCalls = 0
        const userSvc = safeCreateService(
            svcMod,
            {
                limits: { createsPerMinute: history.createsPerMinute },
                models: {
                    ticket: makeSimpleModel({
                        idempotency: false,
                        rateLimitScope: () => {
                            userRateCalls += 1
                            return 'ignored-for-user'
                        },
                    }),
                },
            },
            observe,
            'userLimitEnforced',
        )
        if (!userSvc) return
        let acceptedCount = 0
        for (let i = 0; i < history.createsPerMinute; i += 1) {
            const res = await settled(() =>
                userSvc.create(db.adapter, makeActor('u1'), { model: 'ticket', data: { title: `u1_${i}` } }),
            )
            if ('returned' in res) acceptedCount += 1
        }
        const extra = await settled(() =>
            userSvc.create(db.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'u1_over' } }),
        )
        const otherUser = await settled(() =>
            userSvc.create(db.adapter, makeActor('u2'), { model: 'ticket', data: { title: 'u2_ok' } }),
        )
        observe('userLimitEnforced', {
            acceptedCount,
            extraStatus: 'statusCode' in extra ? extra.statusCode : undefined,
            secondUserOk: 'returned' in otherUser,
            rateScopeSkippedForUser: userRateCalls === 0,
        })

        let sharedIdemCalls = 0
        let sharedOptCalls = 0
        const sharedScope = (ctx: { headers: Headers }) => {
            sharedIdemCalls += 1
            ctx.headers.set('x-mutated-inside', 'yes')
            return 'shared-anon'
        }
        const sharedSvc = safeCreateService(
            svcMod,
            {
                limits: { createsPerMinute: 1 },
                rateLimitScope: () => {
                    sharedOptCalls += 1
                    return 'opt-ignored'
                },
                models: {
                    ticket: makeSimpleModel({
                        idempotency: { anonymousScope: sharedScope },
                    }),
                },
            },
            observe,
            'sharedAnonAndIdempotencyResolverRunsOnce',
        )
        if (!sharedSvc) return
        const outerHeaders = new Headers({ 'x-orig': '1' })
        await settled(() =>
            sharedSvc.create(
                db.adapter,
                { session: null, headers: outerHeaders },
                { model: 'ticket', idempotencyKey: VALID_KEY_1, data: { title: 'a' } },
            ),
        )
        const sharedSecond = await settled(() =>
            sharedSvc.create(
                db.adapter,
                { session: null, headers: new Headers() },
                { model: 'ticket', idempotencyKey: VALID_KEY_2, data: { title: 'b' } },
            ),
        )
        observe('sharedAnonAndIdempotencyResolverRunsOnce', {
            idempotencyResolverCalls: sharedIdemCalls,
            rateResolverCalls: sharedOptCalls,
            headerMutatedOuter: outerHeaders.has('x-mutated-inside'),
            secondOkSameScopeBlocked: 'statusCode' in sharedSecond ? sharedSecond.statusCode : undefined,
        })

        let defRateCalls = 0
        let defRateModel: string | undefined
        let defRateHeaderSeen: string | null = null
        let idemCalls = 0
        let optCalls = 0
        const distinctSvc = safeCreateService(
            svcMod,
            {
                limits: { createsPerMinute: 1 },
                rateLimitScope: () => {
                    optCalls += 1
                    return 'opt'
                },
                models: {
                    ticket: makeSimpleModel({
                        rateLimitScope: (ctx) => {
                            defRateCalls += 1
                            defRateModel = ctx.model
                            defRateHeaderSeen = ctx.headers.get('x-init')
                            ctx.headers.set('x-def-leak', '1')
                            return 'def-rate'
                        },
                        idempotency: {
                            anonymousScope: () => {
                                idemCalls += 1
                                return 'idem-anon'
                            },
                        },
                    }),
                },
            },
            observe,
            'distinctModelRateResolverWins',
        )
        if (!distinctSvc) return
        const distinctHeaders = new Headers({ 'x-init': 'ok' })
        await settled(() =>
            distinctSvc.create(
                db.adapter,
                { session: null, headers: distinctHeaders },
                { model: 'ticket', idempotencyKey: VALID_KEY_1, data: { title: 'c' } },
            ),
        )
        observe('distinctModelRateResolverWins', {
            defRateCalls,
            defRateModel,
            defRateHeaderSeen,
            idempotencyCalls: idemCalls,
            optionsRateCalls: optCalls,
            headerMutatedOuter: distinctHeaders.has('x-def-leak'),
        })

        const scopeReturns: unknown[] = ['', 123, 'x'.repeat(513), 'y'.repeat(512)]
        let scopeIdx = 0
        const scopeFallbackSvc = safeCreateService(
            svcMod,
            {
                limits: { createsPerMinute: 1 },
                models: {
                    ticket: makeSimpleModel({
                        idempotency: false,
                        rateLimitScope: () => scopeReturns[scopeIdx++] as string,
                    }),
                },
            },
            observe,
            'invalidAnd512RateScopes',
        )
        if (!scopeFallbackSvc) return
        const r1 = await settled(() =>
            scopeFallbackSvc.create(db.adapter, makeActor(null), { model: 'ticket', data: { title: 's1' } }),
        )
        const r2 = await settled(() =>
            scopeFallbackSvc.create(db.adapter, makeActor(null), { model: 'ticket', data: { title: 's2' } }),
        )
        const r3 = await settled(() =>
            scopeFallbackSvc.create(db.adapter, makeActor(null), { model: 'ticket', data: { title: 's3' } }),
        )
        const r4 = await settled(() =>
            scopeFallbackSvc.create(db.adapter, makeActor(null), { model: 'ticket', data: { title: 's4' } }),
        )
        observe('invalidAnd512RateScopes', {
            emptyFellBackToAnon: 'returned' in r1,
            nonStringFellBackToAnon: 'statusCode' in r2 && r2.statusCode === 429,
            len513FellBackToAnon: 'statusCode' in r3 && r3.statusCode === 429,
            len512Isolated: 'returned' in r4,
        })

        let fallbackOptCalls = 0
        const optOnlySvc = safeCreateService(
            svcMod,
            {
                limits: { createsPerMinute: 1 },
                rateLimitScope: () => {
                    fallbackOptCalls += 1
                    return 'opt-bucket'
                },
                models: {
                    ticket: makeSimpleModel({ idempotency: false }),
                    bug: makeSimpleModel({ idempotency: false }),
                },
            },
            observe,
            'optionsRateLimitScopeFallback',
        )
        if (!optOnlySvc) return
        await settled(() => optOnlySvc.create(db.adapter, makeActor(null), { model: 'ticket', data: { title: 'm1' } }))
        const bugRes = await settled(() =>
            optOnlySvc.create(db.adapter, makeActor(null), { model: 'bug', data: { title: 'm2' } }),
        )
        observe('optionsRateLimitScopeFallback', {
            optRateCalls: fallbackOptCalls - 1,
            crossModelIsolated: 'returned' in bugRes,
        })

        let managedCount = 0
        for (let i = 0; i < history.createsPerMinute + 2; i += 1) {
            const res = await settled(() =>
                userSvc.create(db.adapter, makeActor('u1'), { model: 'ticket', data: { title: `mg_${i}` } }, true),
            )
            if ('returned' in res) managedCount += 1
        }
        observe('managedBypassesRateLimit', { managedCount })

        const winSvc = safeCreateService(
            svcMod,
            {
                limits: { createsPerMinute: 1 },
                models: { ticket: makeSimpleModel({ idempotency: false }) },
            },
            observe,
            'windowElapsedBehavior',
        )
        if (!winSvc) return
        await settled(() => winSvc.create(db.adapter, makeActor('wuser'), { model: 'ticket', data: { title: 'w0' } }))
        clock.advance(59_999)
        const beforeReset = await settled(() =>
            winSvc.create(db.adapter, makeActor('wuser'), { model: 'ticket', data: { title: 'w1' } }),
        )
        clock.set(1_700_000_000_000 + history.elapsedMs)
        const atElapsed = await settled(() =>
            winSvc.create(db.adapter, makeActor('wuser'), { model: 'ticket', data: { title: 'w2' } }),
        )
        observe('windowElapsedBehavior', {
            beforeResetStatus: 'statusCode' in beforeReset ? beforeReset.statusCode : undefined,
            atElapsedOk: 'returned' in atElapsed,
        })
    })
}

async function driveRateLimitSweep(svcMod: ServiceModule, observe: Observe): Promise<void> {
    await withFakeNow(1_700_000_000_000, async (clock) => {
        let currentScope = ''
        const noopAdapter = {
            create: async <T>(params: { model: string; data: Record<string, unknown> }) =>
                ({ ...params.data, id: '1' }) as T,
            findOne: async <T>() => null as T | null,
            findMany: async <T>() => [] as T[],
            count: async () => 0,
            consumeOne: async <T>() => null as T | null,
            incrementOne: async <T>() => null as T | null,
        }
        let deletedAt10000 = 0
        let deletedAt10001 = 0
        let phase: 'before10001' | 'after10001' = 'before10001'
        const OriginalMap = globalThis.Map
        globalThis.Map = createTrackingMapClass((key) => {
            if (typeof key === 'string' && key.startsWith('ticket:anonymous:sweep_old_')) {
                if (phase === 'before10001') deletedAt10000 += 1
                else deletedAt10001 += 1
            }
        })
        let svc: ReturnType<ServiceModule['createService']> | undefined
        try {
            svc = safeCreateService(
                svcMod,
                {
                    limits: { createsPerMinute: 1 },
                    models: {
                        ticket: {
                            states: { open: { default: true } },
                            fields: {},
                            idempotency: false,
                            rateLimitScope: () => currentScope,
                            access: { create: () => true },
                        },
                    },
                },
                observe,
                'sweepAt10001EvictsExpiredPreservesActive',
            )
        } finally {
            globalThis.Map = OriginalMap
        }
        if (!svc) return
        const emptyHeaders = new Headers()
        let createdBatch = 0
        for (let i = 0; i < 10_000; i += 1) {
            currentScope = `sweep_old_${i}`
            const res = await settled(() =>
                svc.create(noopAdapter, { session: null, headers: emptyHeaders }, { model: 'ticket', data: {} }),
            )
            if ('returned' in res) createdBatch += 1
        }
        clock.set(1_700_000_000_001)
        currentScope = 'sweep_recent'
        const recent = await settled(() =>
            svc.create(noopAdapter, { session: null, headers: emptyHeaders }, { model: 'ticket', data: {} }),
        )
        if ('returned' in recent) createdBatch += 1

        phase = 'after10001'
        clock.set(1_700_000_060_000)
        // Windows size is 10_001 (> 10_000): evicts all 10_000 t=0 keys while keeping t=1 sweep_recent active.
        currentScope = 'sweep_trigger'
        await settled(() =>
            svc.create(noopAdapter, { session: null, headers: emptyHeaders }, { model: 'ticket', data: {} }),
        )

        currentScope = 'sweep_old_0'
        const staleAfterEvict = await settled(() =>
            svc.create(noopAdapter, { session: null, headers: emptyHeaders }, { model: 'ticket', data: {} }),
        )
        currentScope = 'sweep_recent'
        const activeAfterEvict = await settled(() =>
            svc.create(noopAdapter, { session: null, headers: emptyHeaders }, { model: 'ticket', data: {} }),
        )
        observe('sweepAt10001EvictsExpiredPreservesActive', {
            createdBatch,
            deletedAt10000,
            deletedAt10001,
            staleResetOk: 'returned' in staleAfterEvict,
            activeStillBlockedStatus: 'statusCode' in activeAfterEvict ? activeAfterEvict.statusCode : undefined,
        })
    })
}

type CreateScenario = 'auth-isolation' | 'idempotency-replay' | 'resolve-validate' | 'race-hooks-output'

const createScenarios: readonly CreateScenario[] = [
    'auth-isolation',
    'idempotency-replay',
    'resolve-validate',
    'race-hooks-output',
]

interface CreateHistory {
    readonly scenario: CreateScenario
    readonly replayAllow: boolean
}

const createHistoryArb: Arbitrary<CreateHistory> = fc.record({
    scenario: fc.constantFrom<CreateScenario>(...createScenarios),
    replayAllow: fc.boolean(),
})

function buildCreateModel(history: CreateHistory): Entry[] {
    switch (history.scenario) {
        case 'auth-isolation':
            return [
                [
                    'missingCreatePolicy403',
                    {
                        threw: 'APIError',
                        statusCode: 403,
                        code: 'FEEDBACK_ACCESS_DENIED',
                        message: 'Feedback operation denied',
                    },
                ],
                ['missingPolicySkippedIsolated', { readsOnMissing: 0 }],
                [
                    'throwingCreatePolicy403',
                    {
                        threw: 'APIError',
                        statusCode: 403,
                        code: 'FEEDBACK_ACCESS_DENIED',
                        message: 'Feedback operation denied',
                    },
                ],
                [
                    'customApiErrorPassthrough',
                    { threw: 'APIError', statusCode: 403, code: 'CUSTOM_DENY', message: 'custom deny' },
                ],
                [
                    'missingRecordPolicy404',
                    {
                        threw: 'APIError',
                        statusCode: 404,
                        code: 'FEEDBACK_NOT_FOUND',
                        message: 'Feedback record unavailable',
                    },
                ],
                ['booleanTrueAllowed', { accepted: true, replayed: false }],
                [
                    'isolatedHeadersAndChanges',
                    {
                        outerHeaderUntouched: true,
                        policySawOriginalChanges: true,
                        policyModelMatched: true,
                        beforeModelMatched: true,
                        beforePreviousNull: true,
                    },
                ],
                [
                    'managedBypassesPolicyAndSetsStateAndUserId',
                    {
                        state: 'triaged',
                        userId: 'managed_u',
                        defaultNullUserIdExact: true,
                        guardSkipped: true,
                    },
                ],
                [
                    'unknownStateRejected',
                    { threw: 'APIError', statusCode: 400, code: 'FEEDBACK_STATE', message: 'Unknown feedback state' },
                ],
            ]

        case 'idempotency-replay':
            return [
                [
                    'disabledWithKeyRejected',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_IDEMPOTENCY_DISABLED',
                        message: 'This model disables submission keys',
                    },
                ],
                ['disabledWithoutKeyNoTokensStored', { accepted: true, hasToken: false, hasFingerprint: false }],
                [
                    'managedWithKeyReplayAndConflict',
                    {
                        badKeyStatus: 400,
                        replayed: true,
                        mgFirstUserId: 'u_m',
                        managedNullUserId: true,
                        distinctSecondCreated: true,
                        managedSkippedReplayPolicy: true,
                        conflictStatus: 409,
                        managedStateDiffConflict: 409,
                        managedExplicitStatesConflict: 409,
                    },
                ],
                [
                    'replayWithDefaultsAndUndefinedIgnored',
                    {
                        defaultCallsAfterCreate: 1,
                        defaultCallsAfterReplay: 1,
                        secretPersisted: true,
                        authCallsAfterReplay: 1,
                        guardCallsBeforeReplay: 1,
                        guardCallsAfterReplay: history.replayAllow ? 1 : 2,
                        ctxRecordOk: true,
                        ctxChangesSubmittedOnly: true,
                        unmanagedStateIgnoredStatus: history.replayAllow ? 'replayed' : 404,
                        replayResult: history.replayAllow
                            ? { model: 'ticket', accepted: true, replayed: true, leaksSecret: false }
                            : {
                                  threw: 'APIError',
                                  statusCode: 404,
                                  code: 'FEEDBACK_NOT_FOUND',
                                  message: 'Feedback record unavailable',
                              },
                    },
                ],
                ['replayRequiredNullWithDefaultMatchesOmitted', { accepted: true, replayed: true }],
                [
                    'replayMismatchedDbTokenRejected409',
                    history.replayAllow
                        ? { statusCode: 409, code: 'FEEDBACK_IDEMPOTENCY_CONFLICT' }
                        : { statusCode: 404, code: 'FEEDBACK_NOT_FOUND' },
                ],
                ['replayPolicyApiErrorAfterGuard', { guardRan: true, statusCode: 403, code: 'REPLAY_BLOCK' }],
                ['replayPolicyNonApiThrowAfterGuard', { guardRan: true, statusCode: 404, code: 'FEEDBACK_NOT_FOUND' }],
                ['guardThrowStopsReplayBefore404', { statusCode: 429, code: 'GUARD_BLOCK' }],
                [
                    'conflictRunsGuardOnceWithIsolatedEventAndReturns409',
                    {
                        guardRan: true,
                        guardModel: 'ticket',
                        outerUntouched: true,
                        statusCode: 409,
                        code: 'FEEDBACK_IDEMPOTENCY_CONFLICT',
                    },
                ],
                ['deferredValidationRunsBeforeConflict', { statusCode: 400, code: 'FEEDBACK_VALIDATION' }],
            ]

        case 'resolve-validate':
            return [
                [
                    'resolveRunsNormalizesAndIsolatedHeaders',
                    {
                        resolvedFieldStored: 'RESOLVED_TAG',
                        userId: 'u1',
                        undefinedKeyAbsentInDb: true,
                        outerHeaderIntact: true,
                        resolveContextMatched: true,
                        guardSawEvent: true,
                        storedTitleUntouched: true,
                    },
                ],
                [
                    'resolveManagedSkipsProvidedUsesOmitted',
                    { providedKept: 'explicit', omittedResolved: 'RESOLVED_OPT' },
                ],
                ['resolveInvalidStorageRejected', { statusCode: 400, code: 'FEEDBACK_FIELDS' }],
                ['checkSizeAfterResolveEnforced', { statusCode: 400, code: 'FEEDBACK_SIZE' }],
                ['modelValidateMutationIsolated', { storedTitle: 'ok' }],
                ['modelValidateIssuesMessage', { statusCode: 400, code: 'FEEDBACK_VALIDATION', message: 'bad model' }],
                [
                    'modelValidateIssuesDefaultMsg',
                    { statusCode: 400, code: 'FEEDBACK_VALIDATION', message: 'Feedback model validation failed' },
                ],
                [
                    'modelValidateEmptyIssuesDefaultMsg',
                    { statusCode: 400, code: 'FEEDBACK_VALIDATION', message: 'Feedback model validation failed' },
                ],
                [
                    'modelValidateThrows',
                    { statusCode: 400, code: 'FEEDBACK_VALIDATION', message: 'Feedback model validation failed' },
                ],
            ]

        case 'race-hooks-output':
            return [
                [
                    'beforeHookOrderAndAbort',
                    {
                        order: ['create.before', 'beforeEnter'],
                        status: 500,
                        code: 'FEEDBACK_HOOK_FAILED',
                        message: 'Feedback before hook failed',
                        dbCount: 0,
                    },
                ],
                ['beforeHookBooleanRejected', { status: 500, code: 'FEEDBACK_HOOK_FAILED' }],
                ['beforeHookApiErrorPassthrough', { status: 400, code: 'BEFORE_ERR' }],
                [
                    'uniqueRaceWinnerReplayAndConflict',
                    {
                        winnerReplayOk: true,
                        recheckAuthDeniesRaceStatus: 403,
                        recheckOmitsDefaultInChanges: true,
                        guardCallsDuringRace: 3,
                        conflictStatus: 409,
                        lookupFailRethrowsOriginal: 'lookup_broken',
                        noTokenRethrowsOriginal: true,
                        noTokenNoFindOneCalled: true,
                    },
                ],
                [
                    'afterHookOrderErrorLoggingAndOnHookError',
                    {
                        hookOrder: ['create.after', 'afterEnter'],
                        previousWasNull: true,
                        hookResult: { status: 'failed', failed: ['create.after'] },
                        logEntriesOk: true,
                        onHookErrorFullMatch: true,
                    },
                ],
                ['afterHookFailWithoutLoggerOrObserver', { status: 'failed', failed: ['create.after'] }],
                ['afterHookBooleanTreatedAsFailure', { status: 'failed', failed: ['create.after'] }],
                [
                    'skippedHooksOnCleanCreate',
                    {
                        model: 'ticket',
                        output: 'ok',
                        changed: true,
                        status: 'skipped',
                        failed: [],
                        revision: 0,
                        timestampsMatchNow: true,
                    },
                ],
                ['completedHooksStatus', { status: 'completed', failed: [] }],
                [
                    'outputPresentFailureDegradesToFailed',
                    {
                        model: 'ticket',
                        revision: 0,
                        hooks: { status: 'skipped', failed: [] },
                        changed: true,
                        accepted: true,
                        replayed: false,
                        output: 'failed',
                        record: null,
                        persistedInDb: true,
                    },
                ],
            ]

        default:
            throw new Error(`Unhandled create scenario: ${String(history.scenario)}`)
    }
}

async function driveAuthIsolation(svcMod: ServiceModule, observe: Observe): Promise<void> {
    const db = createMemoryDb()
    const noAccess = safeCreateService(
        svcMod,
        {
            guard: () => {
                throw new Error('guard should be skipped when managed')
            },
            models: {
                ticket: {
                    states: { open: { default: true }, triaged: {} },
                    fields: { title: { type: 'string' } },
                    idempotency: false,
                },
            },
        },
        observe,
        'missingCreatePolicy403',
    )
    if (!noAccess) return
    const spy = createHeaderSpy(new Headers({ 'x-spy': '1' }))
    observe(
        'missingCreatePolicy403',
        await settled(() =>
            noAccess.create(
                db.adapter,
                { session: makeUserSession('u1'), headers: spy.headers },
                { model: 'ticket', data: { title: 'a' } },
            ),
        ),
    )
    observe('missingPolicySkippedIsolated', { readsOnMissing: spy.reads() })

    const throwingPolicy = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    idempotency: false,
                    access: {
                        create: () => {
                            throw new Error('policy error')
                        },
                    },
                }),
            },
        },
        observe,
        'throwingCreatePolicy403',
    )
    if (!throwingPolicy) return
    observe(
        'throwingCreatePolicy403',
        await settled(() =>
            throwingPolicy.create(db.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'a' } }),
        ),
    )

    const customApi = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    idempotency: false,
                    access: {
                        create: () => {
                            throw new APIError('FORBIDDEN', { code: 'CUSTOM_DENY', message: 'custom deny' })
                        },
                    },
                }),
            },
        },
        observe,
        'customApiErrorPassthrough',
    )
    if (!customApi) return
    observe(
        'customApiErrorPassthrough',
        await settled(() => customApi.create(db.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'a' } })),
    )

    const recModel = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    idempotency: false,
                    access: {
                        create: () => true,
                        read: () => false,
                    },
                }),
            },
        },
        observe,
        'missingRecordPolicy404',
    )
    if (!recModel) return
    const created = await tryRun(
        () => recModel.create(db.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'readable' } }),
        observe,
        'missingRecordPolicy404',
    )
    if (!created) return
    observe(
        'missingRecordPolicy404',
        await settled(() => recModel.read(db.adapter, makeActor('u1'), { model: 'ticket', id: created.id })),
    )
    observe('booleanTrueAllowed', { accepted: created.accepted, replayed: created.replayed })

    let sawOriginal = false
    let policyModelMatched = false
    let beforeModelMatched = false
    let beforePreviousNull = false
    const outerHeaders = new Headers({ 'x-test': 'outer' })
    const isolationSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    idempotency: false,
                    access: {
                        create: (ctx) => {
                            policyModelMatched = ctx.model === 'ticket'
                            ctx.headers.set('x-leak', '1')
                            ;(ctx.changes as Record<string, unknown>).title = 'hacked'
                            return true
                        },
                    },
                    hooks: {
                        create: {
                            before: (ctx) => {
                                beforeModelMatched = ctx.model === 'ticket'
                                beforePreviousNull = ctx.previous === null
                                sawOriginal = ctx.changes.title === 'clean' && !ctx.headers.has('x-leak')
                            },
                        },
                    },
                }),
            },
        },
        observe,
        'isolatedHeadersAndChanges',
    )
    if (!isolationSvc) return
    const isoOk = await tryRun(
        () =>
            isolationSvc.create(
                db.adapter,
                { session: makeUserSession('u1'), headers: outerHeaders },
                { model: 'ticket', data: { title: 'clean' } },
            ),
        observe,
        'isolatedHeadersAndChanges',
    )
    if (!isoOk) return
    observe('isolatedHeadersAndChanges', {
        outerHeaderUntouched: !outerHeaders.has('x-leak'),
        policySawOriginalChanges: sawOriginal,
        policyModelMatched,
        beforeModelMatched,
        beforePreviousNull,
    })

    const managedRes = await tryRun(
        () =>
            noAccess.create(
                db.adapter,
                makeActor(null),
                { model: 'ticket', data: { title: 'm1' }, state: 'triaged', userId: 'managed_u' },
                true,
            ),
        observe,
        'managedBypassesPolicyAndSetsStateAndUserId',
    )
    const managedDefaultRes = await tryRun(
        () => noAccess.create(db.adapter, makeActor(null), { model: 'ticket', data: { title: 'm2' } }, true),
        observe,
        'managedBypassesPolicyAndSetsStateAndUserId',
    )
    if (!managedRes || !managedDefaultRes) return
    const unwrappedMg = unwrapCreate(managedRes)
    const unwrappedMgDefault = unwrapCreate(managedDefaultRes)
    const defaultSnap = db.snapshot('feedback_ticket').find((r) => r.id === unwrappedMgDefault.id)
    observe('managedBypassesPolicyAndSetsStateAndUserId', {
        state: unwrappedMg.record?.state,
        userId: unwrappedMg.record?.userId,
        defaultNullUserIdExact: defaultSnap?.userId === null,
        guardSkipped: true,
    })

    observe(
        'unknownStateRejected',
        await settled(() =>
            noAccess.create(
                db.adapter,
                makeActor(null),
                { model: 'ticket', data: { title: 'm3' }, state: 'nope' },
                true,
            ),
        ),
    )
}

async function driveIdempotencyReplay(svcMod: ServiceModule, history: CreateHistory, observe: Observe): Promise<void> {
    const db = createMemoryDb({ enforceUniqueSubmissionToken: true })
    const noIdemSvc = safeCreateService(
        svcMod,
        { models: { ticket: makeSimpleModel({ idempotency: false }) } },
        observe,
        'disabledWithKeyRejected',
    )
    if (!noIdemSvc) return
    observe(
        'disabledWithKeyRejected',
        await settled(() =>
            noIdemSvc.create(db.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_1,
                data: { title: 'a' },
            }),
        ),
    )
    const noIdemOk = await tryRun(
        () => noIdemSvc.create(db.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'a' } }),
        observe,
        'disabledWithoutKeyNoTokensStored',
    )
    if (!noIdemOk) return
    const noIdemSnap = db.snapshot('feedback_ticket').find((r) => r.id === noIdemOk.id)
    observe('disabledWithoutKeyNoTokensStored', {
        accepted: noIdemOk.accepted,
        hasToken: noIdemSnap?.submissionToken !== undefined,
        hasFingerprint: noIdemSnap?.submissionFingerprint !== undefined,
    })

    const db2 = createMemoryDb({ enforceUniqueSubmissionToken: true })
    const managedSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    states: { open: { default: true }, closed: {} },
                    idempotency: { replay: () => false },
                }),
            },
        },
        observe,
        'managedWithKeyReplayAndConflict',
    )
    if (!managedSvc) return
    const badKeyMg = await settled(() =>
        managedSvc.create(
            db2.adapter,
            makeActor(null),
            { model: 'ticket', userId: 'u_m', idempotencyKey: 'short', data: { title: 'm' } },
            true,
        ),
    )
    const mgFirst = await tryRun(
        () =>
            managedSvc.create(
                db2.adapter,
                makeActor(null),
                { model: 'ticket', userId: 'u_m', idempotencyKey: VALID_KEY_1, data: { title: 'm' } },
                true,
            ),
        observe,
        'managedWithKeyReplayAndConflict',
    )
    const mgReplay = await tryRun(
        () =>
            managedSvc.create(
                db2.adapter,
                makeActor(null),
                { model: 'ticket', userId: 'u_m', idempotencyKey: VALID_KEY_1, data: { title: 'm' } },
                true,
            ),
        observe,
        'managedWithKeyReplayAndConflict',
    )
    const mgSecondKey = await tryRun(
        () =>
            managedSvc.create(
                db2.adapter,
                makeActor(null),
                { model: 'ticket', userId: 'u_m', idempotencyKey: VALID_KEY_2, data: { title: 'm' } },
                true,
            ),
        observe,
        'managedWithKeyReplayAndConflict',
    )
    const mgConflict = await settled(() =>
        managedSvc.create(
            db2.adapter,
            makeActor(null),
            { model: 'ticket', userId: 'u_m', idempotencyKey: VALID_KEY_1, data: { title: 'm2' } },
            true,
        ),
    )
    const mgStateConflict = await settled(() =>
        managedSvc.create(
            db2.adapter,
            makeActor(null),
            { model: 'ticket', userId: 'u_m', idempotencyKey: VALID_KEY_1, state: 'closed', data: { title: 'm' } },
            true,
        ),
    )
    const mgNoUser = await tryRun(
        () =>
            managedSvc.create(
                db2.adapter,
                makeActor(null),
                { model: 'ticket', idempotencyKey: 'valid_submission_key_mg_null', data: { title: 'mn' } },
                true,
            ),
        observe,
        'managedWithKeyReplayAndConflict',
    )
    const mgExpOpen = await tryRun(
        () =>
            managedSvc.create(
                db2.adapter,
                makeActor(null),
                {
                    model: 'ticket',
                    userId: 'u_m',
                    idempotencyKey: 'valid_submission_key_mg_open',
                    state: 'open',
                    data: { title: 'ms' },
                },
                true,
            ),
        observe,
        'managedWithKeyReplayAndConflict',
    )
    const mgExpClosed = await settled(() =>
        managedSvc.create(
            db2.adapter,
            makeActor(null),
            {
                model: 'ticket',
                userId: 'u_m',
                idempotencyKey: 'valid_submission_key_mg_open',
                state: 'closed',
                data: { title: 'ms' },
            },
            true,
        ),
    )
    if (!mgFirst || !mgReplay || !mgSecondKey || !mgNoUser || !mgExpOpen) return
    observe('managedWithKeyReplayAndConflict', {
        badKeyStatus: 'statusCode' in badKeyMg ? badKeyMg.statusCode : undefined,
        replayed: mgReplay.replayed,
        mgFirstUserId: mgFirst.replayed ? undefined : mgFirst.record?.userId,
        managedNullUserId: !mgNoUser.replayed && mgNoUser.record?.userId === null,
        distinctSecondCreated: !mgSecondKey.replayed && mgSecondKey.id !== mgFirst.id,
        managedSkippedReplayPolicy: mgReplay.replayed,
        conflictStatus: 'statusCode' in mgConflict ? mgConflict.statusCode : undefined,
        managedStateDiffConflict: 'statusCode' in mgStateConflict ? mgStateConflict.statusCode : undefined,
        managedExplicitStatesConflict: 'statusCode' in mgExpClosed ? mgExpClosed.statusCode : undefined,
    })

    let guardCalls = 0
    let defaultCalls = 0
    let authCalls = 0
    let ctxRecordOk = false
    let ctxChangesSubmittedOnly = false
    const replaySvc = safeCreateService(
        svcMod,
        {
            guard: () => {
                guardCalls += 1
            },
            models: {
                ticket: {
                    states: { open: { default: true }, closed: {} },
                    fields: {
                        title: { type: 'string' },
                        note: { type: 'string', required: false },
                        tag: {
                            type: 'string',
                            defaultValue: () => {
                                defaultCalls += 1
                                return 'def-tag'
                            },
                        },
                        secret: { type: 'string', required: false, defaultValue: 'hidden-secret', returned: false },
                    },
                    access: {
                        create: () => {
                            authCalls += 1
                            return true
                        },
                    },
                    idempotency: {
                        replay: (ctx) => {
                            ctxRecordOk = typeof ctx.record?.id === 'string' && ctx.record.id.length > 0
                            ctxChangesSubmittedOnly =
                                ctx.changes.title === 'hello' && !('tag' in ctx.changes) && !('secret' in ctx.changes)
                            return history.replayAllow
                        },
                    },
                },
            },
        },
        observe,
        'replayWithDefaultsAndUndefinedIgnored',
    )
    if (!replaySvc) return
    const db3 = createMemoryDb({ enforceUniqueSubmissionToken: true })
    await tryRun(
        () =>
            replaySvc.create(db3.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_1,
                data: { title: 'hello' },
            }),
        observe,
        'replayWithDefaultsAndUndefinedIgnored',
    )
    const defaultCallsAfterCreate = defaultCalls
    const createdRow3 = db3.snapshot('feedback_ticket')[0]
    const guardBefore = guardCalls
    authCalls = 0
    const replayOutcome = await settled(() =>
        replaySvc.create(db3.adapter, makeActor('u1'), {
            model: 'ticket',
            idempotencyKey: VALID_KEY_1,
            data: { title: 'hello', note: undefined },
        }),
    )
    const defaultCallsAfterReplay = defaultCalls
    const authCallsAfterReplay = authCalls
    const guardCallsAfterReplay = guardCalls
    const ctxRecordOkSnap = ctxRecordOk
    const ctxChangesSubmittedSnap = ctxChangesSubmittedOnly
    await tryRun(
        () =>
            replaySvc.create(db3.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: 'valid_sub_key_ign_state',
                data: { title: 's' },
            }),
        observe,
        'replayWithDefaultsAndUndefinedIgnored',
    )
    const stateIgnOutcome = await settled(() =>
        replaySvc.create(db3.adapter, makeActor('u1'), {
            model: 'ticket',
            idempotencyKey: 'valid_sub_key_ign_state',
            state: 'closed',
            data: { title: 's' },
        }),
    )
    observe('replayWithDefaultsAndUndefinedIgnored', {
        defaultCallsAfterCreate,
        defaultCallsAfterReplay,
        secretPersisted: createdRow3?.secret === 'hidden-secret',
        authCallsAfterReplay,
        guardCallsBeforeReplay: guardBefore,
        guardCallsAfterReplay,
        ctxRecordOk: ctxRecordOkSnap,
        ctxChangesSubmittedOnly: ctxChangesSubmittedSnap,
        unmanagedStateIgnoredStatus:
            'returned' in stateIgnOutcome && Boolean((stateIgnOutcome.returned as { replayed?: boolean }).replayed)
                ? 'replayed'
                : 'statusCode' in stateIgnOutcome
                  ? stateIgnOutcome.statusCode
                  : undefined,
        replayResult:
            'returned' in replayOutcome
                ? {
                      model: (replayOutcome.returned as Record<string, unknown>).model,
                      accepted: (replayOutcome.returned as Record<string, unknown>).accepted,
                      replayed: (replayOutcome.returned as Record<string, unknown>).replayed,
                      leaksSecret: 'record' in (replayOutcome.returned as Record<string, unknown>),
                  }
                : {
                      threw: replayOutcome.threw,
                      statusCode: replayOutcome.statusCode,
                      code: replayOutcome.code,
                      message: replayOutcome.message,
                  },
    })

    const reqDefDb = createMemoryDb({ enforceUniqueSubmissionToken: true })
    const reqDefSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: {
                    states: { open: { default: true } },
                    fields: {
                        title: { type: 'string' },
                        reqDef: { type: 'string', defaultValue: 'd1' },
                    },
                    access: { create: () => true },
                },
            },
        },
        observe,
        'replayRequiredNullWithDefaultMatchesOmitted',
    )
    if (!reqDefSvc) return
    await tryRun(
        () =>
            reqDefSvc.create(reqDefDb.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_1,
                data: { title: 'ok', reqDef: null as never },
            }),
        observe,
        'replayRequiredNullWithDefaultMatchesOmitted',
    )
    const nullRep = await tryRun(
        () =>
            reqDefSvc.create(reqDefDb.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_1,
                data: { title: 'ok' },
            }),
        observe,
        'replayRequiredNullWithDefaultMatchesOmitted',
    )
    if (nullRep) {
        observe('replayRequiredNullWithDefaultMatchesOmitted', {
            accepted: nullRep.accepted,
            replayed: nullRep.replayed,
        })
    }

    const tamperedRow = db3.snapshot('feedback_ticket')[0]!
    const wrongTokAdapter: Pick<DBAdapter, 'findOne' | 'findMany' | 'count'> & {
        create: DBAdapter['create']
        consumeOne: DBAdapter['consumeOne']
        incrementOne: DBAdapter['incrementOne']
    } = {
        ...db3.adapter,
        findOne: async <T>() => ({ ...tamperedRow, submissionToken: 'tampered' }) as T,
    }
    const wrongTokRes = await settled(() =>
        replaySvc.create(wrongTokAdapter, makeActor('u1'), {
            model: 'ticket',
            idempotencyKey: VALID_KEY_1,
            data: { title: 'hello' },
        }),
    )
    observe('replayMismatchedDbTokenRejected409', {
        statusCode: 'statusCode' in wrongTokRes ? wrongTokRes.statusCode : undefined,
        code: 'code' in wrongTokRes ? wrongTokRes.code : undefined,
    })

    let apiErrGuardRan = false
    const replayApiErrSvc = safeCreateService(
        svcMod,
        {
            guard: () => {
                apiErrGuardRan = true
            },
            models: {
                ticket: makeSimpleModel({
                    idempotency: {
                        replay: () => {
                            throw new APIError('FORBIDDEN', { code: 'REPLAY_BLOCK', message: 'replay blocked' })
                        },
                    },
                }),
            },
        },
        observe,
        'replayPolicyApiErrorAfterGuard',
    )
    if (!replayApiErrSvc) return
    await tryRun(
        () =>
            replayApiErrSvc.create(db3.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_2,
                data: { title: 'x' },
            }),
        observe,
        'replayPolicyApiErrorAfterGuard',
    )
    const replayApiRes = await settled(() =>
        replayApiErrSvc.create(db3.adapter, makeActor('u1'), {
            model: 'ticket',
            idempotencyKey: VALID_KEY_2,
            data: { title: 'x' },
        }),
    )
    observe('replayPolicyApiErrorAfterGuard', {
        guardRan: apiErrGuardRan,
        statusCode: 'statusCode' in replayApiRes ? replayApiRes.statusCode : undefined,
        code: 'code' in replayApiRes ? replayApiRes.code : undefined,
    })

    let throwGuardRan = false
    const replayThrowSvc = safeCreateService(
        svcMod,
        {
            guard: () => {
                throwGuardRan = true
            },
            models: {
                ticket: makeSimpleModel({
                    idempotency: {
                        replay: () => {
                            throw new Error('non-api')
                        },
                    },
                }),
            },
        },
        observe,
        'replayPolicyNonApiThrowAfterGuard',
    )
    if (!replayThrowSvc) return
    const replayThrowRes = await settled(() =>
        replayThrowSvc.create(db3.adapter, makeActor('u1'), {
            model: 'ticket',
            idempotencyKey: VALID_KEY_2,
            data: { title: 'x' },
        }),
    )
    observe('replayPolicyNonApiThrowAfterGuard', {
        guardRan: throwGuardRan,
        statusCode: 'statusCode' in replayThrowRes ? replayThrowRes.statusCode : undefined,
        code: 'code' in replayThrowRes ? replayThrowRes.code : undefined,
    })

    const guardBlockSvc = safeCreateService(
        svcMod,
        {
            guard: () => {
                throw new APIError('TOO_MANY_REQUESTS', { code: 'GUARD_BLOCK', message: 'blocked by guard' })
            },
            models: { ticket: makeSimpleModel({ idempotency: { replay: () => false } }) },
        },
        observe,
        'guardThrowStopsReplayBefore404',
    )
    if (!guardBlockSvc) return
    await tryRun(
        () =>
            managedSvc.create(
                db3.adapter,
                makeActor('u9'),
                { model: 'ticket', idempotencyKey: VALID_KEY_1, data: { title: 'g' } },
                true,
            ),
        observe,
        'guardThrowStopsReplayBefore404',
    )
    const gbRes = await settled(() =>
        guardBlockSvc.create(db3.adapter, makeActor('u9'), {
            model: 'ticket',
            idempotencyKey: VALID_KEY_1,
            data: { title: 'g' },
        }),
    )
    observe('guardThrowStopsReplayBefore404', {
        statusCode: 'statusCode' in gbRes ? gbRes.statusCode : undefined,
        code: 'code' in gbRes ? gbRes.code : undefined,
    })

    let conflictGuard = false
    let conflictGuardModel: string | undefined
    const conflictSvc = safeCreateService(
        svcMod,
        {
            guard: (ctx) => {
                conflictGuard = true
                conflictGuardModel = ctx.model
                ctx.headers.set('x-guard-leak', '1')
            },
            models: { ticket: makeSimpleModel() },
        },
        observe,
        'conflictRunsGuardOnceWithIsolatedEventAndReturns409',
    )
    if (!conflictSvc) return
    const conflictHeaders = new Headers({ 'x-c': '1' })
    const cRes = await settled(() =>
        conflictSvc.create(
            db3.adapter,
            { session: makeUserSession('u1'), headers: conflictHeaders },
            { model: 'ticket', idempotencyKey: VALID_KEY_2, data: { title: 'different' } },
        ),
    )
    observe('conflictRunsGuardOnceWithIsolatedEventAndReturns409', {
        guardRan: conflictGuard,
        guardModel: conflictGuardModel,
        outerUntouched: !conflictHeaders.has('x-guard-leak'),
        statusCode: 'statusCode' in cRes ? cRes.statusCode : undefined,
        code: 'code' in cRes ? cRes.code : undefined,
    })

    const deferredSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: {
                    states: { open: { default: true } },
                    fields: {
                        title: { type: 'string' },
                        mustPass: {
                            type: 'string',
                            validator: {
                                input: {
                                    '~standard': {
                                        version: 1,
                                        vendor: 'test',
                                        validate: (v: unknown) =>
                                            v === 'good' ? { value: 'good' } : { issues: [{ message: 'defer fail' }] },
                                    },
                                },
                            },
                        },
                    },
                    access: { create: () => true },
                },
            },
        },
        observe,
        'deferredValidationRunsBeforeConflict',
    )
    if (!deferredSvc) return
    const dbDef = createMemoryDb({ enforceUniqueSubmissionToken: true })
    await tryRun(
        () =>
            deferredSvc.create(dbDef.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_1,
                data: { title: 'one', mustPass: 'good' },
            }),
        observe,
        'deferredValidationRunsBeforeConflict',
    )
    const defErr = await settled(() =>
        deferredSvc.create(dbDef.adapter, makeActor('u1'), {
            model: 'ticket',
            idempotencyKey: VALID_KEY_1,
            data: { title: 'two' },
        }),
    )
    observe('deferredValidationRunsBeforeConflict', {
        statusCode: 'statusCode' in defErr ? defErr.statusCode : undefined,
        code: 'code' in defErr ? defErr.code : undefined,
    })
}

async function driveResolveValidate(svcMod: ServiceModule, observe: Observe): Promise<void> {
    const db = createMemoryDb()
    const outerHeaders = new Headers({ 'x-orig': 'yes' })
    let resolveContextMatched = false
    let guardSawEvent = false
    const svc = safeCreateService(
        svcMod,
        {
            limits: { maxBytes: 128 },
            guard: (ev) => {
                guardSawEvent =
                    ev !== undefined &&
                    ev.model === 'ticket' &&
                    ev.operation === 'create' &&
                    ev.session?.user.id === 'u1'
                ;(ev.changes as Record<string, unknown>).title = 'GUARD_MUT'
            },
            models: {
                ticket: {
                    states: { open: { default: true } },
                    fields: {
                        title: { type: 'string' },
                        tag: {
                            type: 'string',
                            input: false,
                            defaultValue: 'init',
                            resolve: (ctx) => {
                                ctx.headers.set('x-resolve-leak', '1')
                                resolveContextMatched =
                                    ctx.model === 'ticket' &&
                                    ctx.operation === 'create' &&
                                    ctx.session?.user.id === 'u1' &&
                                    ctx.headers.get('x-orig') === 'yes' &&
                                    ctx.changes.title === 'TAG' &&
                                    ctx.targetState === 'open'
                                return typeof ctx.changes.title === 'string' ? `RESOLVED_${ctx.changes.title}` : 'NONE'
                            },
                        },
                        opt: {
                            type: 'string',
                            required: false,
                            input: false,
                            resolve: () => undefined,
                        },
                    },
                    access: { create: () => true },
                },
            },
        },
        observe,
        'resolveRunsNormalizesAndIsolatedHeaders',
    )
    if (!svc) return
    const createdRaw = await tryRun(
        () =>
            svc.create(
                db.adapter,
                { session: makeUserSession('u1'), headers: outerHeaders },
                { model: 'ticket', idempotencyKey: VALID_KEY_1, data: { title: 'TAG' } },
            ),
        observe,
        'resolveRunsNormalizesAndIsolatedHeaders',
    )
    if (!createdRaw) return
    const created = unwrapCreate(createdRaw)
    const dbRow = db.snapshot('feedback_ticket').find((r) => r.id === created.id)
    observe('resolveRunsNormalizesAndIsolatedHeaders', {
        resolvedFieldStored: created.record?.tag,
        userId: created.record?.userId,
        undefinedKeyAbsentInDb: dbRow !== undefined && !Object.hasOwn(dbRow, 'opt'),
        outerHeaderIntact: !outerHeaders.has('x-resolve-leak'),
        resolveContextMatched,
        guardSawEvent,
        storedTitleUntouched: created.record?.title === 'TAG',
    })

    const mgSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: {
                    states: { open: { default: true } },
                    fields: {
                        title: { type: 'string' },
                        provided: {
                            type: 'string',
                            input: false,
                            defaultValue: 'd1',
                            resolve: () => 'SHOULD_NOT_RUN',
                        },
                        omitted: {
                            type: 'string',
                            input: false,
                            defaultValue: 'd2',
                            resolve: () => 'RESOLVED_OPT',
                        },
                    },
                },
            },
        },
        observe,
        'resolveManagedSkipsProvidedUsesOmitted',
    )
    if (!mgSvc) return
    const mgRaw = await tryRun(
        () =>
            mgSvc.create(
                db.adapter,
                makeActor(null),
                { model: 'ticket', data: { title: 'a', provided: 'explicit', omitted: undefined } },
                true,
            ),
        observe,
        'resolveManagedSkipsProvidedUsesOmitted',
    )
    if (!mgRaw) return
    const mgRes = unwrapCreate(mgRaw)
    observe('resolveManagedSkipsProvidedUsesOmitted', {
        providedKept: mgRes.record?.provided,
        omittedResolved: mgRes.record?.omitted,
    })

    const badResolveSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: {
                    states: { open: { default: true } },
                    fields: {
                        badNum: { type: 'number', input: false, defaultValue: 0, resolve: () => Number.NaN },
                    },
                    access: { create: () => true },
                },
            },
        },
        observe,
        'resolveInvalidStorageRejected',
    )
    if (!badResolveSvc) return
    const badRes = await settled(() =>
        badResolveSvc.create(db.adapter, makeActor('u1'), { model: 'ticket', idempotencyKey: VALID_KEY_2, data: {} }),
    )
    observe('resolveInvalidStorageRejected', {
        statusCode: 'statusCode' in badRes ? badRes.statusCode : undefined,
        code: 'code' in badRes ? badRes.code : undefined,
    })

    const bigRes = await settled(() =>
        svc.create(db.adapter, makeActor('u1'), {
            model: 'ticket',
            idempotencyKey: VALID_KEY_2,
            data: { title: 'x'.repeat(115) },
        }),
    )
    observe('checkSizeAfterResolveEnforced', {
        statusCode: 'statusCode' in bigRes ? bigRes.statusCode : undefined,
        code: 'code' in bigRes ? bigRes.code : undefined,
    })

    const validateIsoSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: {
                    states: { open: { default: true } },
                    fields: { title: { type: 'string' } },
                    access: { create: () => true },
                    validate: {
                        '~standard': {
                            version: 1,
                            vendor: 'test',
                            validate: (v: unknown) => {
                                ;(v as Record<string, unknown>).title = 'mutated'
                                return { value: v }
                            },
                        },
                    },
                },
            },
        },
        observe,
        'modelValidateMutationIsolated',
    )
    if (!validateIsoSvc) return
    const dbIso = createMemoryDb()
    const isoRaw = await tryRun(
        () =>
            validateIsoSvc.create(dbIso.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_1,
                data: { title: 'ok' },
            }),
        observe,
        'modelValidateMutationIsolated',
    )
    if (!isoRaw) return
    const isoCreated = unwrapCreate(isoRaw)
    observe('modelValidateMutationIsolated', { storedTitle: isoCreated.record?.title })

    const runValidateFail = async (validateFn: (v: unknown) => unknown) => {
        const s = safeCreateService(
            svcMod,
            {
                models: {
                    ticket: {
                        states: { open: { default: true } },
                        fields: { title: { type: 'string' } },
                        access: { create: () => true },
                        validate: { '~standard': { version: 1, vendor: 'test', validate: validateFn as never } },
                    },
                },
            },
            observe,
            'modelValidateIssuesMessage',
        )
        if (!s) return {}
        const res = await settled(() =>
            s.create(createMemoryDb().adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_1,
                data: { title: 'ok' },
            }),
        )
        return {
            statusCode: 'statusCode' in res ? res.statusCode : undefined,
            code: 'code' in res ? res.code : undefined,
            message: 'message' in res ? res.message : undefined,
        }
    }

    observe('modelValidateIssuesMessage', await runValidateFail(() => ({ issues: [{ message: 'bad model' }] })))
    observe('modelValidateIssuesDefaultMsg', await runValidateFail(() => ({ issues: [{ message: '' }] })))
    observe('modelValidateEmptyIssuesDefaultMsg', await runValidateFail(() => ({ issues: [] })))
    observe(
        'modelValidateThrows',
        await runValidateFail(() => {
            throw new Error('boom')
        }),
    )
}

async function driveRaceHooksOutput(svcMod: ServiceModule, observe: Observe): Promise<void> {
    const beforeOrder: string[] = []
    const db = createMemoryDb()
    const beforeFailSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: {
                    states: {
                        open: {
                            default: true,
                            hooks: {
                                beforeEnter: () => {
                                    beforeOrder.push('beforeEnter')
                                    throw new Error('enter failed')
                                },
                            },
                        },
                    },
                    fields: { title: { type: 'string' } },
                    access: { create: () => true },
                    hooks: {
                        create: {
                            before: () => {
                                beforeOrder.push('create.before')
                            },
                        },
                    },
                },
            },
        },
        observe,
        'beforeHookOrderAndAbort',
    )
    if (!beforeFailSvc) return
    const bfRes = await settled(() =>
        beforeFailSvc.create(db.adapter, makeActor('u1'), {
            model: 'ticket',
            idempotencyKey: VALID_KEY_1,
            data: { title: 'a' },
        }),
    )
    observe('beforeHookOrderAndAbort', {
        order: beforeOrder,
        status: 'statusCode' in bfRes ? bfRes.statusCode : undefined,
        code: 'code' in bfRes ? bfRes.code : undefined,
        message: 'message' in bfRes ? bfRes.message : undefined,
        dbCount: db.snapshot('feedback_ticket').length,
    })

    const beforeBoolSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    idempotency: false,
                    hooks: { create: { before: (() => false) as never } },
                }),
            },
        },
        observe,
        'beforeHookBooleanRejected',
    )
    if (!beforeBoolSvc) return
    const boolRes = await settled(() =>
        beforeBoolSvc.create(db.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'a' } }),
    )
    observe('beforeHookBooleanRejected', {
        status: 'statusCode' in boolRes ? boolRes.statusCode : undefined,
        code: 'code' in boolRes ? boolRes.code : undefined,
    })

    const beforeApiSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    idempotency: false,
                    hooks: {
                        create: {
                            before: () => {
                                throw new APIError('BAD_REQUEST', { code: 'BEFORE_ERR', message: 'before api' })
                            },
                        },
                    },
                }),
            },
        },
        observe,
        'beforeHookApiErrorPassthrough',
    )
    if (!beforeApiSvc) return
    const apiRes = await settled(() =>
        beforeApiSvc.create(db.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'a' } }),
    )
    observe('beforeHookApiErrorPassthrough', {
        status: 'statusCode' in apiRes ? apiRes.statusCode : undefined,
        code: 'code' in apiRes ? apiRes.code : undefined,
    })

    let raceGuardCalls = 0
    let raceInserted = false
    const raceDb = createMemoryDb({
        enforceUniqueSubmissionToken: true,
        onBeforeCreate(_model, row, insertDirect) {
            if (!raceInserted) {
                raceInserted = true
                insertDirect({ ...row, id: 'race_winner' })
            }
        },
    })
    const raceSvc = safeCreateService(
        svcMod,
        {
            guard: () => {
                raceGuardCalls += 1
            },
            models: { ticket: makeSimpleModel() },
        },
        observe,
        'uniqueRaceWinnerReplayAndConflict',
    )
    if (!raceSvc) return
    const winnerRes = await tryRun(
        () =>
            raceSvc.create(raceDb.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_1,
                data: { title: 'r' },
            }),
        observe,
        'uniqueRaceWinnerReplayAndConflict',
    )
    let authCalls = 0
    let secondAuthSawDefault = false
    let recheckInserted = false
    const recheckDb = createMemoryDb({
        enforceUniqueSubmissionToken: true,
        onBeforeCreate(_model, row, insertDirect) {
            if (!recheckInserted) {
                recheckInserted = true
                insertDirect({ ...row, id: 'recheck_winner' })
            }
        },
    })
    const recheckDenySvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    fields: { title: { type: 'string' }, defTag: { type: 'string', defaultValue: 'd' } },
                    access: {
                        create: (ctx) => {
                            authCalls += 1
                            if (authCalls === 2) secondAuthSawDefault = 'defTag' in ctx.changes
                            return authCalls === 1
                        },
                    },
                }),
            },
        },
        observe,
        'uniqueRaceWinnerReplayAndConflict',
    )
    if (!recheckDenySvc) return
    const recheckRes = await settled(() =>
        recheckDenySvc.create(recheckDb.adapter, makeActor('u1'), {
            model: 'ticket',
            idempotencyKey: VALID_KEY_1,
            data: { title: 'rc' },
        }),
    )

    const raceConflictDb = createMemoryDb({
        enforceUniqueSubmissionToken: true,
        onBeforeCreate(_model, row, insertDirect) {
            insertDirect({ ...row, id: 'conflict_winner', submissionFingerprint: 'v1:other' })
        },
    })
    const raceConflictRes = await settled(() =>
        raceSvc.create(raceConflictDb.adapter, makeActor('u1'), {
            model: 'ticket',
            idempotencyKey: VALID_KEY_2,
            data: { title: 'r' },
        }),
    )
    let findCount = 0
    const lookupFailDb = createMemoryDb({
        failOnCreate: () => new Error('lookup_broken'),
        failOnFindOne: () => (++findCount === 2 ? new Error('find_failed') : undefined),
    })
    const lookupFailRes = await settled(() =>
        raceSvc.create(lookupFailDb.adapter, makeActor('u1'), {
            model: 'ticket',
            idempotencyKey: VALID_KEY_2,
            data: { title: 'r' },
        }),
    )
    const noTokenDb = createMemoryDb({
        failOnCreate: () => new Error('create_down'),
    })
    let noTokenFindCalls = 0
    const noTokenAdapter: DBAdapter = {
        ...noTokenDb.adapter,
        findOne: async <T>(params: Parameters<DBAdapter['findOne']>[0]) => {
            noTokenFindCalls += 1
            return noTokenDb.adapter.findOne<T>(params)
        },
    }
    const noTokenSvc = safeCreateService(
        svcMod,
        { models: { ticket: makeSimpleModel({ idempotency: false }) } },
        observe,
        'uniqueRaceWinnerReplayAndConflict',
    )
    if (!noTokenSvc || !winnerRes) return
    const noTokenErr = await settled(() =>
        noTokenSvc.create(noTokenAdapter, makeActor('u1'), { model: 'ticket', data: { title: 'x' } }),
    )
    observe('uniqueRaceWinnerReplayAndConflict', {
        winnerReplayOk: winnerRes.accepted && winnerRes.replayed && winnerRes.id === 'race_winner',
        recheckAuthDeniesRaceStatus: 'statusCode' in recheckRes ? recheckRes.statusCode : undefined,
        recheckOmitsDefaultInChanges: !secondAuthSawDefault,
        guardCallsDuringRace: raceGuardCalls,
        conflictStatus: 'statusCode' in raceConflictRes ? raceConflictRes.statusCode : undefined,
        lookupFailRethrowsOriginal: 'message' in lookupFailRes ? lookupFailRes.message : undefined,
        noTokenRethrowsOriginal: 'message' in noTokenErr && noTokenErr.message === 'create_down',
        noTokenNoFindOneCalled: noTokenFindCalls === 0,
    })

    const hookOrder: string[] = []
    let previousWasNull = false
    let capturedHookInfo:
        | {
              readonly model: string
              readonly operation: string
              readonly id: string | null
              readonly hook: string
              readonly hasError: boolean
          }
        | undefined
    const logger = createTestLogger()
    const afterSvc = safeCreateService(
        svcMod,
        {
            onHookError: (info) => {
                capturedHookInfo = {
                    model: info.model,
                    operation: info.operation,
                    id: info.id,
                    hook: info.hook,
                    hasError: info.error instanceof Error,
                }
                throw new Error('observer crashed')
            },
            models: {
                ticket: {
                    states: {
                        open: {
                            default: true,
                            hooks: {
                                afterEnter: () => {
                                    hookOrder.push('afterEnter')
                                },
                            },
                        },
                    },
                    fields: { title: { type: 'string' } },
                    access: { create: () => true },
                    hooks: {
                        create: {
                            after: (ctx) => {
                                hookOrder.push('create.after')
                                previousWasNull = ctx.previous === null
                                throw new Error('after failed')
                            },
                        },
                    },
                },
            },
        },
        observe,
        'afterHookOrderErrorLoggingAndOnHookError',
    )
    if (!afterSvc) return
    const afterRaw = await tryRun(
        () =>
            afterSvc.create(
                db.adapter,
                makeActor('u1'),
                { model: 'ticket', idempotencyKey: VALID_KEY_1, data: { title: 'hooked' } },
                false,
                logger,
            ),
        observe,
        'afterHookOrderErrorLoggingAndOnHookError',
    )
    if (!afterRaw) return
    const afterRes = unwrapCreate(afterRaw)
    const meta0 = logger.entries[0]?.meta as Record<string, unknown> | undefined
    const meta1 = logger.entries[1]?.meta as Record<string, unknown> | undefined
    observe('afterHookOrderErrorLoggingAndOnHookError', {
        hookOrder,
        previousWasNull,
        hookResult: afterRes.hooks,
        logEntriesOk:
            logger.entries.length === 2 &&
            logger.entries[0]?.message === 'better-feedback after hook failed' &&
            meta0?.model === 'ticket' &&
            meta0?.operation === 'create' &&
            meta0?.id === afterRes.id &&
            meta0?.hook === 'create.after' &&
            meta0?.error !== undefined &&
            logger.entries[1]?.message === 'better-feedback onHookError failed' &&
            meta1?.model === 'ticket' &&
            meta1?.operation === 'create' &&
            meta1?.id === afterRes.id &&
            meta1?.hook === 'create.after' &&
            meta1?.error !== undefined,
        onHookErrorFullMatch:
            capturedHookInfo?.model === 'ticket' &&
            capturedHookInfo.operation === 'create' &&
            capturedHookInfo.id === afterRes.id &&
            capturedHookInfo.hook === 'create.after' &&
            capturedHookInfo.hasError,
    })

    const noObsAfterSvc = safeCreateService(
        svcMod,
        {
            onHookError: () => {
                throw new Error('observer fail without logger')
            },
            models: {
                ticket: makeSimpleModel({
                    idempotency: false,
                    hooks: {
                        create: {
                            after: () => {
                                throw new Error('after fail no logger')
                            },
                        },
                    },
                }),
            },
        },
        observe,
        'afterHookFailWithoutLoggerOrObserver',
    )
    if (!noObsAfterSvc) return
    const noObsRaw = await tryRun(
        () => noObsAfterSvc.create(db.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'nl' } }),
        observe,
        'afterHookFailWithoutLoggerOrObserver',
    )
    if (noObsRaw) observe('afterHookFailWithoutLoggerOrObserver', unwrapCreate(noObsRaw).hooks)

    const boolAfterSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    idempotency: false,
                    hooks: { create: { after: (() => true) as never } },
                }),
            },
        },
        observe,
        'afterHookBooleanTreatedAsFailure',
    )
    if (!boolAfterSvc) return
    const boolAfterRaw = await tryRun(
        () => boolAfterSvc.create(db.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'b' } }),
        observe,
        'afterHookBooleanTreatedAsFailure',
    )
    if (boolAfterRaw) observe('afterHookBooleanTreatedAsFailure', unwrapCreate(boolAfterRaw).hooks)

    await withFakeNow(1_700_000_005_000, async (clock) => {
        const cleanSvc = safeCreateService(
            svcMod,
            { models: { ticket: makeSimpleModel({ idempotency: false }) } },
            observe,
            'skippedHooksOnCleanCreate',
        )
        if (!cleanSvc) return
        const cleanRaw = await tryRun(
            () => cleanSvc.create(db.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'clean' } }),
            observe,
            'skippedHooksOnCleanCreate',
        )
        if (!cleanRaw) return
        const cleanRes = unwrapCreate(cleanRaw)
        observe('skippedHooksOnCleanCreate', {
            model: cleanRes.model,
            output: cleanRes.output,
            changed: cleanRes.changed,
            status: cleanRes.hooks.status,
            failed: cleanRes.hooks.failed,
            revision: cleanRes.revision,
            timestampsMatchNow:
                cleanRes.record?.createdAt instanceof Date &&
                cleanRes.record.createdAt.getTime() === clock.get() &&
                cleanRes.record.updatedAt instanceof Date &&
                cleanRes.record.updatedAt.getTime() === clock.get(),
        })
    })

    const completedSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    idempotency: false,
                    hooks: { create: { after: () => {} } },
                }),
            },
        },
        observe,
        'completedHooksStatus',
    )
    if (!completedSvc) return
    const completedRaw = await tryRun(
        () => completedSvc.create(db.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'c' } }),
        observe,
        'completedHooksStatus',
    )
    if (completedRaw) observe('completedHooksStatus', unwrapCreate(completedRaw).hooks)

    const outFailSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: {
                    states: { open: { default: true } },
                    fields: {
                        title: {
                            type: 'string',
                            validator: {
                                output: {
                                    '~standard': {
                                        version: 1,
                                        vendor: 'test',
                                        validate: () => ({ issues: [{ message: 'bad output' }] }),
                                    },
                                },
                            },
                        },
                    },
                    access: { create: () => true },
                },
            },
        },
        observe,
        'outputPresentFailureDegradesToFailed',
    )
    if (!outFailSvc) return
    const dbOut = createMemoryDb()
    const outFailRaw = await tryRun(
        () =>
            outFailSvc.create(dbOut.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_1,
                data: { title: 'ok' },
            }),
        observe,
        'outputPresentFailureDegradesToFailed',
    )
    if (!outFailRaw) return
    const outFailRes = unwrapCreate(outFailRaw)
    observe('outputPresentFailureDegradesToFailed', {
        model: outFailRes.model,
        revision: outFailRes.revision,
        hooks: outFailRes.hooks,
        changed: outFailRes.changed,
        accepted: outFailRes.accepted,
        replayed: outFailRes.replayed,
        output: outFailRes.output,
        record: outFailRes.record,
        persistedInDb: dbOut.snapshot('feedback_ticket').some((r) => r.id === outFailRes.id),
    })
}

type MutationScenario =
    | 'read-and-list-scope'
    | 'update-and-transition'
    | 'delete-and-conflicts'
    | 'hook-failures-and-noop'

const mutationScenarios: readonly MutationScenario[] = [
    'read-and-list-scope',
    'update-and-transition',
    'delete-and-conflicts',
    'hook-failures-and-noop',
]

interface MutationHistory {
    readonly scenario: MutationScenario
    readonly serial: boolean
}

const mutationHistoryArb: Arbitrary<MutationHistory> = fc.record({
    scenario: fc.constantFrom<MutationScenario>(...mutationScenarios),
    serial: fc.boolean(),
})

function buildMutationModel(history: MutationHistory): Entry[] {
    switch (history.scenario) {
        case 'read-and-list-scope':
            return [
                ['readNotFound404', { statusCode: 404, code: 'FEEDBACK_NOT_FOUND' }],
                ['readAccessDenied404', { statusCode: 404, code: 'FEEDBACK_NOT_FOUND' }],
                [
                    'readBeforeHookBoolAndThrow',
                    { boolStatus: 500, boolCode: 'FEEDBACK_HOOK_FAILED', apiStatus: 400, apiCode: 'R_ERR' },
                ],
                [
                    'readOkAndHooksAndNoHooksVariants',
                    {
                        idMatch: true,
                        prevNull: true,
                        hookStatus: 'completed',
                        noHookModelOk: true,
                        omitHooksReadOk: true,
                    },
                ],
                [
                    'listDeniedCases',
                    {
                        missing: { status: 403, code: 'FEEDBACK_ACCESS_DENIED' },
                        missingPolicyReads: 0,
                        falseVal: { status: 403, code: 'FEEDBACK_ACCESS_DENIED' },
                        undefVal: { status: 403, code: 'FEEDBACK_ACCESS_DENIED' },
                        errThrow: { status: 403, code: 'FEEDBACK_ACCESS_DENIED' },
                        omitAccessObj: { status: 403, code: 'FEEDBACK_ACCESS_DENIED' },
                        apiPass: { status: 401, code: 'L_ERR' },
                    },
                ],
                [
                    'listScopeNonObjectAndExtraKey',
                    { nonObj: 403, extraKey: 403, nonArrayWhere: 403, exact20Ok: true, over20: 403 },
                ],
                [
                    'listScopeTermValidation',
                    {
                        badTermObj: 403,
                        badTermKey: 403,
                        unknownField: 403,
                        protoField: 403,
                        transformed: 403,
                        nonScalar: 403,
                        badOp: 403,
                    },
                ],
                [
                    'listScopeInValidation',
                    {
                        notArr: 403,
                        empty: 403,
                        over100: 403,
                        badElem: 403,
                        in1MatchedIds: ['n2'],
                        numInMatchedIds: ['n2'],
                        strInMatchedIds: ['n2'],
                        numInClauseShapeOk: true,
                        strInClauseShapeOk: true,
                        in100Ok: true,
                    },
                ],
                [
                    'listScopeScalarValidation',
                    {
                        undefVal: 403,
                        arrayVal: 403,
                        objVal: 403,
                        badNum: 403,
                        nullAndDateAndBoolOk: true,
                        scalarClauseShapeOk: true,
                    },
                ],
                [
                    'listScopeReturnedFalseAllowedAndOrderAndHooks',
                    {
                        ids: history.serial ? ['2', '10'] : ['10', '2'],
                        defaultIds: ['10', '2'],
                        listAccessCtxMatched: true,
                        prevNullInListBefore: true,
                        afterFailedId: null,
                        afterFailedList: ['list.after'],
                        noHookListOk: true,
                        omitHooksListOk: true,
                    },
                ],
            ]

        case 'update-and-transition':
            return [
                [
                    'emptyUpdateSkipsHooksAndPreservesRevision',
                    { changed: false, revision: 0, hooks: { status: 'skipped', failed: [] }, staleStatus: 409 },
                ],
                [
                    'unknownTransitionStatePrechecksBeforeFind',
                    { statusCode: 400, code: 'FEEDBACK_STATE', dbQueriesAfterBadState: 0 },
                ],
                [
                    'noopTransitionSkipsHooksAndPreservesRevision',
                    {
                        changed: false,
                        revision: 0,
                        state: 'open',
                        hooks: { status: 'skipped', failed: [] },
                        hooksRan: 0,
                        staleStatus: 409,
                    },
                ],
                [
                    'validUpdateRunsValidateAndHooksAndIncrementsRevision',
                    {
                        changed: true,
                        revision: 1,
                        title: 'v2',
                        validateFailStatus: 400,
                        updatedAtAdvanced: true,
                        afterPrevTitle: 'v1',
                        afterRecTitle: 'v2',
                    },
                ],
                [
                    'transitionOrderOnUpdateAndChanges',
                    {
                        changed: true,
                        revision: 2,
                        state: 'closed',
                        hookOrder: [
                            'transition.before',
                            'beforeLeave',
                            'beforeEnter',
                            'afterLeave',
                            'afterEnter',
                            'transition.after',
                        ],
                        previousState: 'open',
                        targetState: 'closed',
                        beforeSawAutoStamp: 'stamped',
                        afterPrevState: 'open',
                        afterRecState: 'closed',
                        validateSkippedOnTransition: true,
                        noHooksTransitionsWork: true,
                        omitHooksAndLegacyStateOk: true,
                    },
                ],
            ]

        case 'delete-and-conflicts':
            return [
                ['missingRecordTargets404', { update: 404, transition: 404, delete: 404 }],
                ['precheckRevisionMismatch409', { update: 409, transition: 409, delete: 409 }],
                ['concurrentIncrementOneRace409', { updateStatus: 409, transitionStatus: 409, afterHooksRan: 0 }],
                [
                    'deleteSuccessAndConcurrentConsumeOneRace409',
                    {
                        deleted: true,
                        hookStatus: 'completed',
                        beforePrevMatched: true,
                        afterPrevMatched: true,
                        recordNullInAfter: true,
                        goneInDb: true,
                        minimalNoHooksDeleteOk: true,
                        omitHooksDeleteOk: true,
                        mutateAuthDenied404: true,
                        mutateManagedBypassOk: true,
                        raceStatus: 409,
                        raceAfterRan: 0,
                    },
                ],
            ]

        case 'hook-failures-and-noop':
            return [
                [
                    'beforeFailuresPreventPersistence',
                    {
                        updateStatus: 500,
                        transitionStatus: 500,
                        deleteStatus: 500,
                        dbRevisionUntouched: 0,
                        dbRowStillPresent: true,
                    },
                ],
                [
                    'afterMultiFailureReportsAllWithoutAborting',
                    {
                        changed: true,
                        state: 'closed',
                        revision: 1,
                        hookResult: { status: 'failed', failed: ['afterLeave', 'transition.after'] },
                        onHookErrors: ['afterLeave', 'transition.after'],
                        loggerErrors: 2,
                    },
                ],
            ]

        default:
            throw new Error(`Unhandled mutation scenario: ${String(history.scenario)}`)
    }
}

async function driveReadAndListScope(svcMod: ServiceModule, history: MutationHistory, observe: Observe): Promise<void> {
    const db = createMemoryDb()
    const svc = safeCreateService(
        svcMod,
        {
            limits: { maxPage: 5 },
            models: {
                ticket: makeSimpleModel({
                    access: {
                        create: () => true,
                        read: (ctx) => ctx.record?.title !== 'secret-denied',
                        list: () => ({ where: [] }),
                    },
                }),
            },
        },
        observe,
        'readNotFound404',
    )
    if (!svc) return
    const okRec = await tryRun(
        () =>
            svc.create(db.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_1,
                data: { title: 'ok' },
            }),
        observe,
        'readNotFound404',
    )
    const deniedRec = await tryRun(
        () =>
            svc.create(db.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_2,
                data: { title: 'secret-denied' },
            }),
        observe,
        'readNotFound404',
    )
    if (!okRec || !deniedRec) return

    const r404 = await settled(() => svc.read(db.adapter, makeActor('u1'), { model: 'ticket', id: 'missing' }))
    const rAccess = await settled(() => svc.read(db.adapter, makeActor('u1'), { model: 'ticket', id: deniedRec.id }))
    observe('readNotFound404', {
        statusCode: 'statusCode' in r404 ? r404.statusCode : undefined,
        code: 'code' in r404 ? r404.code : undefined,
    })
    observe('readAccessDenied404', {
        statusCode: 'statusCode' in rAccess ? rAccess.statusCode : undefined,
        code: 'code' in rAccess ? rAccess.code : undefined,
    })

    const boolSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    access: { read: () => true },
                    hooks: { read: { before: (() => true) as never } },
                }),
            },
        },
        observe,
        'readBeforeHookBoolAndThrow',
    )
    const apiSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    access: { read: () => true },
                    hooks: {
                        read: {
                            before: () => {
                                throw new APIError('BAD_REQUEST', { code: 'R_ERR', message: 'read err' })
                            },
                        },
                    },
                }),
            },
        },
        observe,
        'readBeforeHookBoolAndThrow',
    )
    if (!boolSvc || !apiSvc) return
    const rBool = await settled(() => boolSvc.read(db.adapter, makeActor('u1'), { model: 'ticket', id: okRec.id }))
    const rApi = await settled(() => apiSvc.read(db.adapter, makeActor('u1'), { model: 'ticket', id: okRec.id }))
    observe('readBeforeHookBoolAndThrow', {
        boolStatus: 'statusCode' in rBool ? rBool.statusCode : undefined,
        boolCode: 'code' in rBool ? rBool.code : undefined,
        apiStatus: 'statusCode' in rApi ? rApi.statusCode : undefined,
        apiCode: 'code' in rApi ? rApi.code : undefined,
    })

    let readPrevNull = false
    const goodReadSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    hooks: {
                        read: {
                            before: (ctx) => {
                                readPrevNull = ctx.previous === null
                            },
                            after: () => {},
                        },
                    },
                }),
            },
        },
        observe,
        'readOkAndHooksAndNoHooksVariants',
    )
    const emptyHookReadSvc = safeCreateService(
        svcMod,
        { models: { ticket: makeSimpleModel({ hooks: {} }) } },
        observe,
        'readOkAndHooksAndNoHooksVariants',
    )
    if (!goodReadSvc || !emptyHookReadSvc) return
    const rGood = await tryRun(
        () => goodReadSvc.read(db.adapter, makeActor('u1'), { model: 'ticket', id: okRec.id }),
        observe,
        'readOkAndHooksAndNoHooksVariants',
    )
    const rNoHooks = await tryRun(
        () => emptyHookReadSvc.read(db.adapter, makeActor('u1'), { model: 'ticket', id: okRec.id }),
        observe,
        'readOkAndHooksAndNoHooksVariants',
    )
    const rOmitHooks = await tryRun(
        () => svc.read(db.adapter, makeActor('u1'), { model: 'ticket', id: okRec.id }),
        observe,
        'readOkAndHooksAndNoHooksVariants',
    )
    if (!rGood || !rNoHooks || !rOmitHooks) return
    observe('readOkAndHooksAndNoHooksVariants', {
        idMatch: rGood.record?.id === okRec.id,
        prevNull: readPrevNull,
        hookStatus: rGood.hooks?.status,
        noHookModelOk: rNoHooks.model === 'ticket' && rNoHooks.hooks?.status === 'skipped',
        omitHooksReadOk: rOmitHooks.record?.id === okRec.id && rOmitHooks.hooks?.status === 'skipped',
    })

    const listOutcome = async (fn: unknown, customHeaders?: Headers) => {
        const s = safeCreateService(
            svcMod,
            { models: { ticket: makeSimpleModel({ access: fn !== undefined ? { list: fn as never } : {} }) } },
            observe,
            'listDeniedCases',
        )
        if (!s) return {}
        const res = await settled(() =>
            s.list(
                db.adapter,
                { session: makeUserSession('u1'), headers: customHeaders ?? new Headers() },
                { model: 'ticket' },
            ),
        )
        return {
            status: 'statusCode' in res ? res.statusCode : undefined,
            code: 'code' in res ? res.code : undefined,
        }
    }
    const omitAccessListSvc = safeCreateService(
        svcMod,
        { models: { ticket: { states: { open: { default: true } }, fields: { title: { type: 'string' } } } } },
        observe,
        'listDeniedCases',
    )
    if (!omitAccessListSvc) return
    const omitRes = await settled(() => omitAccessListSvc.list(db.adapter, makeActor('u1'), { model: 'ticket' }))
    const listSpy = createHeaderSpy(new Headers({ 'x-list': '1' }))
    observe('listDeniedCases', {
        missing: await listOutcome(undefined, listSpy.headers),
        missingPolicyReads: listSpy.reads(),
        falseVal: await listOutcome(() => false),
        undefVal: await listOutcome(() => undefined),
        errThrow: await listOutcome(() => {
            throw new Error('fail')
        }),
        omitAccessObj: {
            status: 'statusCode' in omitRes ? omitRes.statusCode : undefined,
            code: 'code' in omitRes ? omitRes.code : undefined,
        },
        apiPass: await listOutcome(() => {
            throw new APIError('UNAUTHORIZED', { code: 'L_ERR', message: 'unauth' })
        }),
    })

    const listScopeStatus = async (
        scopeObj: unknown,
        fields: Record<string, FeedbackField> = { title: { type: 'string' } },
        adapterArg = db.adapter,
    ) => {
        const s = safeCreateService(
            svcMod,
            {
                models: {
                    ticket: {
                        states: { open: { default: true }, closed: {} },
                        fields,
                        list: { filters: ['state'] },
                        access: { list: () => scopeObj as never },
                    },
                },
            },
            observe,
            'listScopeNonObjectAndExtraKey',
        )
        if (!s) return -1
        const res = await settled(() => s.list(adapterArg, makeActor('u1'), { model: 'ticket' }))
        return 'returned' in res ? 'ok' : 'statusCode' in res ? (res.statusCode ?? -1) : res.threw
    }
    observe('listScopeNonObjectAndExtraKey', {
        nonObj: await listScopeStatus('bad'),
        extraKey: await listScopeStatus({ where: [], extra: 1 }),
        nonArrayWhere: await listScopeStatus({ where: 'no' }),
        exact20Ok:
            (await listScopeStatus({
                where: Array.from({ length: 20 }, () => ({ field: 'state', value: 'open' })),
            })) === 'ok',
        over20: await listScopeStatus({ where: Array.from({ length: 21 }, () => ({ field: 'state', value: 'open' })) }),
    })
    observe('listScopeTermValidation', {
        badTermObj: await listScopeStatus({ where: ['bad'] }),
        badTermKey: await listScopeStatus({ where: [{ field: 'state', value: 'open', extra: 1 }] }),
        unknownField: await listScopeStatus({ where: [{ field: 'missing', value: 'x' }] }),
        protoField: await listScopeStatus({ where: [{ field: 'toString', value: 'x' }] }),
        transformed: await listScopeStatus(
            { where: [{ field: 'title', value: 'x' }] },
            { title: { type: 'string', transform: { input: (v) => String(v) } } },
        ),
        nonScalar: await listScopeStatus({ where: [{ field: 'meta', value: 'x' }] }, { meta: { type: 'json' } }),
        badOp: await listScopeStatus({ where: [{ field: 'state', operator: 'contains', value: 'o' }] }),
    })

    const dbIn = createMemoryDb()
    dbIn.seedRow('feedback_ticket', {
        id: 'n1',
        userId: 'u1',
        state: 'closed',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        score: 1,
    })
    dbIn.seedRow('feedback_ticket', {
        id: 'n2',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        score: 2,
    })
    const capturedWheres: Where[][] = []
    const spyAdapter: typeof dbIn.adapter = {
        ...dbIn.adapter,
        findMany: async <T>(params: Parameters<DBAdapter['findMany']>[0]) => {
            if (params.where) capturedWheres.push(structuredClone(params.where))
            return dbIn.adapter.findMany<T>(params)
        },
    }
    const runScopedList = async (scopeObj: unknown) => {
        const s = safeCreateService(
            svcMod,
            {
                models: {
                    ticket: {
                        states: { open: { default: true }, closed: {} },
                        fields: { score: { type: 'number' } },
                        access: { list: () => scopeObj as never },
                    },
                },
            },
            observe,
            'listScopeInValidation',
        )
        if (!s) return undefined
        return tryRun(() => s.list(spyAdapter, makeActor('u1'), { model: 'ticket' }), observe, 'listScopeInValidation')
    }
    capturedWheres.length = 0
    const in1Page = await runScopedList({ where: [{ field: 'score', operator: 'in', value: [2] }] })
    capturedWheres.length = 0
    const numInPage = await runScopedList({ where: [{ field: 'score', operator: 'in', value: [2, 3] }] })
    const numWhere = capturedWheres[0]?.[0]
    capturedWheres.length = 0
    const strInPage = await runScopedList({ where: [{ field: 'state', operator: 'in', value: ['open', 'other'] }] })
    const strWhere = capturedWheres[0]?.[0]
    observe('listScopeInValidation', {
        notArr: await listScopeStatus({ where: [{ field: 'state', operator: 'in', value: 'open' }] }),
        empty: await listScopeStatus({ where: [{ field: 'state', operator: 'in', value: [] }] }),
        over100: await listScopeStatus({
            where: [{ field: 'state', operator: 'in', value: Array.from({ length: 101 }, () => 'open') }],
        }),
        badElem: await listScopeStatus(
            { where: [{ field: 'score', operator: 'in', value: ['nan'] }] },
            { score: { type: 'number' } },
        ),
        in1MatchedIds: in1Page?.records.map((r) => String(r.id)) ?? [],
        numInMatchedIds: numInPage?.records.map((r) => String(r.id)) ?? [],
        strInMatchedIds: strInPage?.records.map((r) => String(r.id)) ?? [],
        numInClauseShapeOk:
            numWhere?.field === 'score' &&
            numWhere.operator === 'in' &&
            numWhere.connector === 'AND' &&
            Array.isArray(numWhere.value) &&
            typeof numWhere.value[0] === 'number',
        strInClauseShapeOk:
            strWhere?.field === 'state' &&
            strWhere.operator === 'in' &&
            strWhere.connector === 'AND' &&
            Array.isArray(strWhere.value) &&
            typeof strWhere.value[0] === 'string',
        in100Ok:
            (await listScopeStatus(
                { where: [{ field: 'score', operator: 'in', value: Array.from({ length: 100 }, (_, i) => i) }] },
                { score: { type: 'number' } },
            )) === 'ok',
    })

    capturedWheres.length = 0
    const scalarOk = await runScopedList({
        where: [
            { field: 'state', value: null },
            { field: 'createdAt', operator: 'gte', value: new Date(1_600_000_000_000) },
        ],
    })
    const scalarWhere = capturedWheres[0]?.[1]
    observe('listScopeScalarValidation', {
        undefVal: await listScopeStatus({ where: [{ field: 'state', value: undefined }] }),
        arrayVal: await listScopeStatus({ where: [{ field: 'state', value: ['open'] }] }),
        objVal: await listScopeStatus({ where: [{ field: 'state', value: { nested: 1 } }] }),
        badNum: await listScopeStatus(
            { where: [{ field: 'score', value: Number.NaN }] },
            { score: { type: 'number' } },
        ),
        nullAndDateAndBoolOk:
            scalarOk !== undefined &&
            (await listScopeStatus({ where: [{ field: 'flag', value: true }] }, { flag: { type: 'boolean' } })) ===
                'ok',
        scalarClauseShapeOk: scalarWhere?.operator === 'gte' && scalarWhere.connector === 'AND',
    })

    const dbOrder = createMemoryDb({ serialIds: history.serial })
    dbOrder.seedRow('feedback_ticket', {
        id: '10',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'ten',
        hiddenSecret: 'sec',
    })
    dbOrder.seedRow('feedback_ticket', {
        id: '2',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'two',
        hiddenSecret: 'sec',
    })
    const logger = createTestLogger()
    let listAccessCtxMatched = false
    let listBeforePrevNull = false
    const listHooksSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: {
                    states: { open: { default: true } },
                    fields: { title: { type: 'string' }, hiddenSecret: { type: 'string', returned: false } },
                    access: {
                        list: (ctx) => {
                            listAccessCtxMatched =
                                ctx.model === 'ticket' &&
                                ctx.operation === 'list' &&
                                ctx.record === null &&
                                ctx.session?.user.id === 'u1'
                            return { where: [{ field: 'hiddenSecret', value: 'sec' }] }
                        },
                    },
                    hooks: {
                        list: {
                            before: (ctx) => {
                                listBeforePrevNull =
                                    ctx.previous === null &&
                                    ctx.model === 'ticket' &&
                                    ctx.operation === 'list' &&
                                    ctx.session?.user.id === 'u1'
                            },
                            after: () => {
                                throw new Error('list after fail')
                            },
                        },
                    },
                },
            },
        },
        observe,
        'listScopeReturnedFalseAllowedAndOrderAndHooks',
    )
    const noHookListSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: {
                    states: { open: { default: true } },
                    fields: { title: { type: 'string' } },
                    list: { orderBy: ['createdAt'] },
                    access: { list: () => ({ where: [] }) },
                    hooks: {},
                },
            },
        },
        observe,
        'listScopeReturnedFalseAllowedAndOrderAndHooks',
    )
    const dbOrderDefault = createMemoryDb({ serialIds: false })
    dbOrderDefault.seedRow('feedback_ticket', {
        id: '10',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'ten',
    })
    dbOrderDefault.seedRow('feedback_ticket', {
        id: '2',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'two',
    })
    if (!listHooksSvc || !noHookListSvc) return
    const listed = await tryRun(
        () => listHooksSvc.list(dbOrder.adapter, makeActor('u1'), { model: 'ticket' }, history.serial, logger),
        observe,
        'listScopeReturnedFalseAllowedAndOrderAndHooks',
    )
    const noHookListed = await tryRun(
        () =>
            noHookListSvc.list(dbOrderDefault.adapter, makeActor('u1'), {
                model: 'ticket',
                orderBy: { field: 'createdAt', direction: 'asc' },
            }),
        observe,
        'listScopeReturnedFalseAllowedAndOrderAndHooks',
    )
    const omitHooksListed = await tryRun(
        () => svc.list(dbOrderDefault.adapter, makeActor('u1'), { model: 'ticket' }),
        observe,
        'listScopeReturnedFalseAllowedAndOrderAndHooks',
    )
    if (!listed || !noHookListed || !omitHooksListed) return
    observe('listScopeReturnedFalseAllowedAndOrderAndHooks', {
        ids: listed.records?.map((r) => String(r.id)),
        defaultIds: noHookListed.records?.map((r) => String(r.id)),
        listAccessCtxMatched,
        prevNullInListBefore: listBeforePrevNull,
        afterFailedId: (logger.entries[0]?.meta as Record<string, unknown> | undefined)?.id,
        afterFailedList: listed.hooks?.failed,
        noHookListOk: noHookListed.hooks?.status === 'skipped',
        omitHooksListOk: omitHooksListed.hooks?.status === 'skipped',
    })
}

async function driveUpdateAndTransition(svcMod: ServiceModule, observe: Observe): Promise<void> {
    const db = createMemoryDb()
    let validateCalls = 0
    const hookOrder: string[] = []
    let prevState: string | undefined
    let targetState: string | null | undefined
    let sawAutoStamp: unknown
    let updateAfterPrevTitle: unknown
    let updateAfterRecTitle: unknown
    let transAfterPrevState: unknown
    let transAfterRecState: unknown

    const svc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: {
                    states: {
                        open: {
                            default: true,
                            hooks: {
                                beforeLeave: () => {
                                    hookOrder.push('beforeLeave')
                                },
                                afterLeave: () => {
                                    hookOrder.push('afterLeave')
                                },
                            },
                        },
                        closed: {
                            hooks: {
                                beforeEnter: (ctx) => {
                                    hookOrder.push('beforeEnter')
                                    prevState = ctx.previous?.state
                                    targetState = ctx.targetState
                                    sawAutoStamp = ctx.changes.autoStamp
                                },
                                afterEnter: () => {
                                    hookOrder.push('afterEnter')
                                },
                            },
                        },
                    },
                    fields: {
                        title: { type: 'string' },
                        autoStamp: { type: 'string', required: false, input: false, onUpdate: () => 'stamped' },
                    },
                    access: { create: () => true, update: () => true, transition: () => true },
                    validate: {
                        '~standard': {
                            version: 1,
                            vendor: 'test',
                            validate: (v: unknown) => {
                                validateCalls += 1
                                return (v as Record<string, unknown>).title === 'fail_model'
                                    ? { issues: [{ message: 'invalid update' }] }
                                    : { value: v }
                            },
                        },
                    },
                    hooks: {
                        update: {
                            before: () => {
                                hookOrder.push('update.before')
                            },
                            after: (ctx) => {
                                hookOrder.push('update.after')
                                updateAfterPrevTitle = ctx.previous?.title
                                updateAfterRecTitle = ctx.record?.title
                            },
                        },
                        transition: {
                            before: () => {
                                hookOrder.push('transition.before')
                            },
                            after: (ctx) => {
                                hookOrder.push('transition.after')
                                transAfterPrevState = ctx.previous?.state
                                transAfterRecState = ctx.record?.state
                            },
                        },
                    },
                },
            },
        },
        observe,
        'validUpdateRunsValidateAndHooksAndIncrementsRevision',
    )

    const noAutoSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: {
                    states: { open: { default: true }, closed: {} },
                    fields: { title: { type: 'string' } },
                    access: { create: () => true, update: () => true, transition: () => true },
                    validate: {
                        '~standard': {
                            version: 1,
                            vendor: 'test',
                            validate: (v: unknown) => {
                                validateCalls += 1
                                return { value: v }
                            },
                        },
                    },
                    hooks: {
                        update: {
                            before: () => {
                                hookOrder.push('shouldNotRun')
                            },
                        },
                        transition: {
                            before: () => {
                                hookOrder.push('shouldNotRun')
                            },
                        },
                    },
                },
            },
        },
        observe,
        'emptyUpdateSkipsHooksAndPreservesRevision',
    )
    if (!svc || !noAutoSvc) return

    const createdNoAuto = await tryRun(
        () =>
            noAutoSvc.create(db.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_1,
                data: { title: 'v1' },
            }),
        observe,
        'emptyUpdateSkipsHooksAndPreservesRevision',
    )
    if (!createdNoAuto) return
    const emptyUpdRaw = await tryRun(
        () =>
            noAutoSvc.mutate(db.adapter, makeActor('u1'), 'update', {
                model: 'ticket',
                id: createdNoAuto.id,
                revision: 0,
                data: {},
            }),
        observe,
        'emptyUpdateSkipsHooksAndPreservesRevision',
    )
    if (!emptyUpdRaw) return
    const emptyUpd = unwrapMutate(emptyUpdRaw)
    const staleEmpty = await settled(() =>
        noAutoSvc.mutate(db.adapter, makeActor('u1'), 'update', {
            model: 'ticket',
            id: createdNoAuto.id,
            revision: 9,
            data: {},
        }),
    )
    observe('emptyUpdateSkipsHooksAndPreservesRevision', {
        changed: emptyUpd.changed,
        revision: emptyUpd.revision,
        hooks: emptyUpd.hooks,
        staleStatus: 'statusCode' in staleEmpty ? staleEmpty.statusCode : undefined,
    })

    validateCalls = 0
    const badTrans = await settled(() =>
        noAutoSvc.mutate(db.adapter, makeActor('u1'), 'transition', {
            model: 'ticket',
            id: 'never_found',
            revision: 0,
            state: 'nope',
        }),
    )
    observe('unknownTransitionStatePrechecksBeforeFind', {
        statusCode: 'statusCode' in badTrans ? badTrans.statusCode : undefined,
        code: 'code' in badTrans ? badTrans.code : undefined,
        dbQueriesAfterBadState: validateCalls,
    })

    const noopTransRaw = await tryRun(
        () =>
            noAutoSvc.mutate(db.adapter, makeActor('u1'), 'transition', {
                model: 'ticket',
                id: createdNoAuto.id,
                revision: 0,
                state: 'open',
            }),
        observe,
        'noopTransitionSkipsHooksAndPreservesRevision',
    )
    if (!noopTransRaw) return
    const noopTrans = unwrapMutate(noopTransRaw)
    const staleNoop = await settled(() =>
        noAutoSvc.mutate(db.adapter, makeActor('u1'), 'transition', {
            model: 'ticket',
            id: createdNoAuto.id,
            revision: 9,
            state: 'open',
        }),
    )
    observe('noopTransitionSkipsHooksAndPreservesRevision', {
        changed: noopTrans.changed,
        revision: noopTrans.revision,
        state: noopTrans.record?.state,
        hooks: noopTrans.hooks,
        hooksRan: hookOrder.length,
        staleStatus: 'statusCode' in staleNoop ? staleNoop.statusCode : undefined,
    })

    const dbTrans = createMemoryDb()
    const created2 = await withFakeNow(1_000_000, async () =>
        tryRun(
            () =>
                svc.create(dbTrans.adapter, makeActor('u1'), {
                    model: 'ticket',
                    idempotencyKey: VALID_KEY_1,
                    data: { title: 'v1' },
                }),
            observe,
            'validUpdateRunsValidateAndHooksAndIncrementsRevision',
        ),
    )
    if (!created2) return
    const updFail = await settled(() =>
        svc.mutate(dbTrans.adapter, makeActor('u1'), 'update', {
            model: 'ticket',
            id: created2.id,
            revision: 0,
            data: { title: 'fail_model' },
        }),
    )
    const updOkRaw = await tryRun(
        () =>
            svc.mutate(dbTrans.adapter, makeActor('u1'), 'update', {
                model: 'ticket',
                id: created2.id,
                revision: 0,
                data: { title: 'v2' },
            }),
        observe,
        'validUpdateRunsValidateAndHooksAndIncrementsRevision',
    )
    if (!updOkRaw) return
    const updOk = unwrapMutate(updOkRaw)
    observe('validUpdateRunsValidateAndHooksAndIncrementsRevision', {
        changed: updOk.changed,
        revision: updOk.revision,
        title: updOk.record?.title,
        validateFailStatus: 'statusCode' in updFail ? updFail.statusCode : undefined,
        updatedAtAdvanced:
            updOk.record?.updatedAt instanceof Date && updOk.record.updatedAt.getTime() > 1_700_000_000_000,
        afterPrevTitle: updateAfterPrevTitle,
        afterRecTitle: updateAfterRecTitle,
    })

    hookOrder.length = 0
    validateCalls = 0
    const transOkRaw = await tryRun(
        () =>
            svc.mutate(dbTrans.adapter, makeActor('u1'), 'transition', {
                model: 'ticket',
                id: created2.id,
                revision: 1,
                state: 'closed',
            }),
        observe,
        'transitionOrderOnUpdateAndChanges',
    )
    if (!transOkRaw) return
    const transOk = unwrapMutate(transOkRaw)
    const validateDuringTransition = validateCalls

    const noHookSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: {
                    states: { open: { default: true }, closed: {} },
                    fields: { title: { type: 'string' } },
                    access: { create: () => true, update: () => true, transition: () => true },
                    hooks: {},
                },
            },
        },
        observe,
        'transitionOrderOnUpdateAndChanges',
    )
    if (!noHookSvc) return
    const dbNoHook = createMemoryDb()
    const cNoHook = await tryRun(
        () =>
            noHookSvc.create(dbNoHook.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_1,
                data: { title: 'n1' },
            }),
        observe,
        'transitionOrderOnUpdateAndChanges',
    )
    if (!cNoHook) return
    const uNoHook = await tryRun(
        () =>
            noHookSvc.mutate(dbNoHook.adapter, makeActor('u1'), 'update', {
                model: 'ticket',
                id: cNoHook.id,
                revision: 0,
                data: { title: 'n2' },
            }),
        observe,
        'transitionOrderOnUpdateAndChanges',
    )
    const tNoHook = await tryRun(
        () =>
            noHookSvc.mutate(dbNoHook.adapter, makeActor('u1'), 'transition', {
                model: 'ticket',
                id: cNoHook.id,
                revision: 1,
                state: 'closed',
            }),
        observe,
        'transitionOrderOnUpdateAndChanges',
    )
    const omitHookMutSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: {
                    states: { open: { default: true }, closed: {} },
                    fields: { title: { type: 'string' } },
                    access: { create: () => true, update: () => true, transition: () => true },
                },
            },
        },
        observe,
        'transitionOrderOnUpdateAndChanges',
    )
    if (!omitHookMutSvc) return
    const dbOmitMut = createMemoryDb()
    dbOmitMut.seedRow('feedback_ticket', {
        id: 'leg_1',
        userId: 'u1',
        state: 'legacy_archived',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'leg1',
    })
    const cOmit = await tryRun(
        () =>
            omitHookMutSvc.create(dbOmitMut.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_1,
                data: { title: 'o1' },
            }),
        observe,
        'transitionOrderOnUpdateAndChanges',
    )
    if (!cOmit) return
    const uOmit = await tryRun(
        () =>
            omitHookMutSvc.mutate(dbOmitMut.adapter, makeActor('u1'), 'update', {
                model: 'ticket',
                id: cOmit.id,
                revision: 0,
                data: { title: 'o2' },
            }),
        observe,
        'transitionOrderOnUpdateAndChanges',
    )
    const tOmit = await tryRun(
        () =>
            omitHookMutSvc.mutate(dbOmitMut.adapter, makeActor('u1'), 'transition', {
                model: 'ticket',
                id: cOmit.id,
                revision: 1,
                state: 'closed',
            }),
        observe,
        'transitionOrderOnUpdateAndChanges',
    )
    const legUpd = await tryRun(
        () =>
            omitHookMutSvc.mutate(dbOmitMut.adapter, makeActor('u1'), 'update', {
                model: 'ticket',
                id: 'leg_1',
                revision: 0,
                data: { title: 'leg2' },
            }),
        observe,
        'transitionOrderOnUpdateAndChanges',
    )
    observe('transitionOrderOnUpdateAndChanges', {
        changed: transOk.changed,
        revision: transOk.revision,
        state: transOk.record?.state,
        hookOrder: [...hookOrder],
        previousState: prevState,
        targetState,
        beforeSawAutoStamp: sawAutoStamp,
        afterPrevState: transAfterPrevState,
        afterRecState: transAfterRecState,
        validateSkippedOnTransition: validateDuringTransition === 0,
        noHooksTransitionsWork:
            uNoHook !== undefined &&
            tNoHook !== undefined &&
            unwrapMutate(uNoHook).hooks?.status === 'skipped' &&
            unwrapMutate(tNoHook).hooks?.status === 'skipped',
        omitHooksAndLegacyStateOk:
            uOmit !== undefined &&
            tOmit !== undefined &&
            legUpd !== undefined &&
            unwrapMutate(uOmit).hooks?.status === 'skipped' &&
            unwrapMutate(tOmit).hooks?.status === 'skipped' &&
            unwrapMutate(legUpd).record?.state === 'legacy_archived',
    })
}

async function driveDeleteAndConflicts(svcMod: ServiceModule, observe: Observe): Promise<void> {
    const db = createMemoryDb()
    const svc = safeCreateService(
        svcMod,
        { models: { ticket: makeSimpleModel({ idempotency: false }) } },
        observe,
        'missingRecordTargets404',
    )
    if (!svc) return
    observe('missingRecordTargets404', {
        update: await settledStatus(() =>
            svc.mutate(db.adapter, makeActor('u1'), 'update', {
                model: 'ticket',
                id: 'x',
                revision: 0,
                data: { title: 'z' },
            }),
        ),
        transition: await settledStatus(() =>
            svc.mutate(db.adapter, makeActor('u1'), 'transition', {
                model: 'ticket',
                id: 'x',
                revision: 0,
                state: 'closed',
            }),
        ),
        delete: await settledStatus(() =>
            svc.mutate(db.adapter, makeActor('u1'), 'delete', { model: 'ticket', id: 'x', revision: 0 }),
        ),
    })

    const created = await tryRun(
        () => svc.create(db.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'r' } }),
        observe,
        'precheckRevisionMismatch409',
    )
    if (!created) return
    observe('precheckRevisionMismatch409', {
        update: await settledStatus(() =>
            svc.mutate(db.adapter, makeActor('u1'), 'update', {
                model: 'ticket',
                id: created.id,
                revision: 5,
                data: { title: 'z' },
            }),
        ),
        transition: await settledStatus(() =>
            svc.mutate(db.adapter, makeActor('u1'), 'transition', {
                model: 'ticket',
                id: created.id,
                revision: 5,
                state: 'closed',
            }),
        ),
        delete: await settledStatus(() =>
            svc.mutate(db.adapter, makeActor('u1'), 'delete', { model: 'ticket', id: created.id, revision: 5 }),
        ),
    })

    let incAfterCalls = 0
    const incRaceDb = createMemoryDb({
        onBeforeIncrementOne(_model, _where, updateDirect) {
            updateDirect()
        },
    })
    incRaceDb.seedRow('feedback_ticket', {
        id: 'r1',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'init',
    })
    const incRaceSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    hooks: {
                        update: {
                            after: () => {
                                incAfterCalls += 1
                            },
                        },
                        transition: {
                            after: () => {
                                incAfterCalls += 1
                            },
                        },
                    },
                }),
            },
        },
        observe,
        'concurrentIncrementOneRace409',
    )
    if (!incRaceSvc) return
    const uRace = await settled(() =>
        incRaceSvc.mutate(incRaceDb.adapter, makeActor('u1'), 'update', {
            model: 'ticket',
            id: 'r1',
            revision: 0,
            data: { title: 'u' },
        }),
    )
    const tRace = await settled(() =>
        incRaceSvc.mutate(incRaceDb.adapter, makeActor('u1'), 'transition', {
            model: 'ticket',
            id: 'r1',
            revision: 1,
            state: 'closed',
        }),
    )
    observe('concurrentIncrementOneRace409', {
        updateStatus: 'statusCode' in uRace ? uRace.statusCode : undefined,
        transitionStatus: 'statusCode' in tRace ? tRace.statusCode : undefined,
        afterHooksRan: incAfterCalls,
    })

    let beforePrevId: string | undefined
    let afterPrevId: string | undefined
    let delRecordNull = false
    const delSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    idempotency: false,
                    hooks: {
                        delete: {
                            before: (ctx) => {
                                beforePrevId = ctx.previous?.id
                            },
                            after: (ctx) => {
                                afterPrevId = ctx.previous?.id
                                delRecordNull = ctx.record === null
                            },
                        },
                    },
                }),
            },
        },
        observe,
        'deleteSuccessAndConcurrentConsumeOneRace409',
    )
    const minDelSvc = safeCreateService(
        svcMod,
        { models: { ticket: makeSimpleModel({ idempotency: false, hooks: {} }) } },
        observe,
        'deleteSuccessAndConcurrentConsumeOneRace409',
    )
    const omitDelSvc = safeCreateService(
        svcMod,
        { models: { ticket: makeSimpleModel({ idempotency: false }) } },
        observe,
        'deleteSuccessAndConcurrentConsumeOneRace409',
    )
    const denyMutSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    idempotency: false,
                    access: {
                        create: () => true,
                        update: () => false,
                        transition: () => false,
                        delete: () => false,
                    },
                }),
            },
        },
        observe,
        'deleteSuccessAndConcurrentConsumeOneRace409',
    )
    if (!delSvc || !minDelSvc || !omitDelSvc || !denyMutSvc) return
    const dbDel = createMemoryDb()
    const cDel = await tryRun(
        () => delSvc.create(dbDel.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'bye' } }),
        observe,
        'deleteSuccessAndConcurrentConsumeOneRace409',
    )
    const cMin = await tryRun(
        () => minDelSvc.create(dbDel.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'bye2' } }),
        observe,
        'deleteSuccessAndConcurrentConsumeOneRace409',
    )
    const cOmitDel = await tryRun(
        () => omitDelSvc.create(dbDel.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'bye3' } }),
        observe,
        'deleteSuccessAndConcurrentConsumeOneRace409',
    )
    const cDeny = await tryRun(
        () => denyMutSvc.create(dbDel.adapter, makeActor('u1'), { model: 'ticket', data: { title: 'deny' } }),
        observe,
        'deleteSuccessAndConcurrentConsumeOneRace409',
    )
    if (!cDel || !cMin || !cOmitDel || !cDeny) return
    const dRes = await tryRun(
        () => delSvc.mutate(dbDel.adapter, makeActor('u1'), 'delete', { model: 'ticket', id: cDel.id, revision: 0 }),
        observe,
        'deleteSuccessAndConcurrentConsumeOneRace409',
    )
    const dMinRes = await tryRun(
        () => minDelSvc.mutate(dbDel.adapter, makeActor('u1'), 'delete', { model: 'ticket', id: cMin.id, revision: 0 }),
        observe,
        'deleteSuccessAndConcurrentConsumeOneRace409',
    )
    const dOmitRes = await tryRun(
        () =>
            omitDelSvc.mutate(dbDel.adapter, makeActor('u1'), 'delete', {
                model: 'ticket',
                id: cOmitDel.id,
                revision: 0,
            }),
        observe,
        'deleteSuccessAndConcurrentConsumeOneRace409',
    )
    const denyU = await settled(() =>
        denyMutSvc.mutate(dbDel.adapter, makeActor('u1'), 'update', {
            model: 'ticket',
            id: cDeny.id,
            revision: 0,
            data: { title: 'x' },
        }),
    )
    const denyT = await settled(() =>
        denyMutSvc.mutate(dbDel.adapter, makeActor('u1'), 'transition', {
            model: 'ticket',
            id: cDeny.id,
            revision: 0,
            state: 'closed',
        }),
    )
    const denyD = await settled(() =>
        denyMutSvc.mutate(dbDel.adapter, makeActor('u1'), 'delete', {
            model: 'ticket',
            id: cDeny.id,
            revision: 0,
        }),
    )
    const mgUpd = await tryRun(
        () =>
            denyMutSvc.mutate(
                dbDel.adapter,
                makeActor(null),
                'update',
                { model: 'ticket', id: cDeny.id, revision: 0, data: { title: 'bypassed' } },
                true,
            ),
        observe,
        'deleteSuccessAndConcurrentConsumeOneRace409',
    )

    let delRaceAfter = 0
    const delRaceDb = createMemoryDb({
        onBeforeConsumeOne(_model, _where, deleteDirect) {
            deleteDirect()
        },
    })
    delRaceDb.seedRow('feedback_ticket', {
        id: 'r_del',
        userId: 'u1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
        title: 'gone',
    })
    const delRaceSvc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: makeSimpleModel({
                    hooks: {
                        delete: {
                            after: () => {
                                delRaceAfter += 1
                            },
                        },
                    },
                }),
            },
        },
        observe,
        'deleteSuccessAndConcurrentConsumeOneRace409',
    )
    if (!delRaceSvc || !dRes || !dMinRes || !dOmitRes || !mgUpd) return
    const drRes = await settled(() =>
        delRaceSvc.mutate(delRaceDb.adapter, makeActor('u1'), 'delete', {
            model: 'ticket',
            id: 'r_del',
            revision: 0,
        }),
    )
    observe('deleteSuccessAndConcurrentConsumeOneRace409', {
        deleted: 'deleted' in dRes ? dRes.deleted : undefined,
        hookStatus: dRes.hooks?.status,
        beforePrevMatched: beforePrevId === cDel.id,
        afterPrevMatched: afterPrevId === cDel.id,
        recordNullInAfter: delRecordNull,
        goneInDb: dbDel.snapshot('feedback_ticket').length === 1,
        minimalNoHooksDeleteOk: 'deleted' in dMinRes && dMinRes.deleted && dMinRes.hooks?.status === 'skipped',
        omitHooksDeleteOk: 'deleted' in dOmitRes && dOmitRes.deleted && dOmitRes.hooks?.status === 'skipped',
        mutateAuthDenied404:
            'statusCode' in denyU &&
            denyU.statusCode === 404 &&
            'statusCode' in denyT &&
            denyT.statusCode === 404 &&
            'statusCode' in denyD &&
            denyD.statusCode === 404,
        mutateManagedBypassOk: unwrapMutate(mgUpd).record?.title === 'bypassed',
        raceStatus: 'statusCode' in drRes ? drRes.statusCode : undefined,
        raceAfterRan: delRaceAfter,
    })
}

async function driveHookFailuresAndNoop(svcMod: ServiceModule, observe: Observe): Promise<void> {
    const db = createMemoryDb()
    const svc = safeCreateService(
        svcMod,
        {
            models: {
                ticket: {
                    states: {
                        open: {
                            default: true,
                            hooks: {
                                beforeLeave: () => {
                                    throw new Error('leave failed')
                                },
                            },
                        },
                        closed: {},
                    },
                    fields: { title: { type: 'string' } },
                    access: { create: () => true, update: () => true, transition: () => true, delete: () => true },
                    hooks: {
                        update: {
                            before: () => {
                                throw new Error('upd before')
                            },
                        },
                        delete: {
                            before: () => {
                                throw new Error('del before')
                            },
                        },
                    },
                },
            },
        },
        observe,
        'beforeFailuresPreventPersistence',
    )
    if (!svc) return
    const c = await tryRun(
        () =>
            svc.create(db.adapter, makeActor('u1'), {
                model: 'ticket',
                idempotencyKey: VALID_KEY_1,
                data: { title: 'init' },
            }),
        observe,
        'beforeFailuresPreventPersistence',
    )
    if (!c) return
    const uFail = await settled(() =>
        svc.mutate(db.adapter, makeActor('u1'), 'update', {
            model: 'ticket',
            id: c.id,
            revision: 0,
            data: { title: 'n' },
        }),
    )
    const tFail = await settled(() =>
        svc.mutate(db.adapter, makeActor('u1'), 'transition', {
            model: 'ticket',
            id: c.id,
            revision: 0,
            state: 'closed',
        }),
    )
    const dFail = await settled(() =>
        svc.mutate(db.adapter, makeActor('u1'), 'delete', { model: 'ticket', id: c.id, revision: 0 }),
    )
    const snap = db.snapshot('feedback_ticket')[0]
    observe('beforeFailuresPreventPersistence', {
        updateStatus: 'statusCode' in uFail ? uFail.statusCode : undefined,
        transitionStatus: 'statusCode' in tFail ? tFail.statusCode : undefined,
        deleteStatus: 'statusCode' in dFail ? dFail.statusCode : undefined,
        dbRevisionUntouched: snap?.revision,
        dbRowStillPresent: snap !== undefined,
    })

    const onHookErrors: string[] = []
    const logger = createTestLogger()
    const multiAfterSvc = safeCreateService(
        svcMod,
        {
            onHookError: (info) => {
                onHookErrors.push(info.hook)
            },
            models: {
                ticket: {
                    states: {
                        open: {
                            default: true,
                            hooks: {
                                afterLeave: () => {
                                    throw new Error('afterLeave boom')
                                },
                            },
                        },
                        closed: {
                            hooks: {
                                afterEnter: () => {},
                            },
                        },
                    },
                    fields: { title: { type: 'string' } },
                    access: { create: () => true, transition: () => true },
                    hooks: {
                        transition: {
                            after: (() => false) as never,
                        },
                    },
                },
            },
        },
        observe,
        'afterMultiFailureReportsAllWithoutAborting',
    )
    if (!multiAfterSvc) return
    const mRaw = await tryRun(
        () =>
            multiAfterSvc.mutate(
                db.adapter,
                makeActor('u1'),
                'transition',
                { model: 'ticket', id: c.id, revision: 0, state: 'closed' },
                false,
                logger,
            ),
        observe,
        'afterMultiFailureReportsAllWithoutAborting',
    )
    if (!mRaw) return
    const mRes = unwrapMutate(mRaw)
    observe('afterMultiFailureReportsAllWithoutAborting', {
        changed: mRes.changed,
        state: mRes.record?.state,
        revision: mRes.revision,
        hookResult: mRes.hooks,
        onHookErrors,
        loggerErrors: logger.entries.length,
    })
}

oracleProperty({
    id: 'service/config-limits-and-rate-limit',
    owns: ['packages/better-feedback/src/service.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every service configuration and submission sequence, `createService` enforces limit/allowlist invariants and `create` enforces per-user and bounded anonymous scoped sliding-window rate limits with eviction past 10,000 entries.',
        authority: 'service.ts (createService, checkRateLimit)',
        limits: 'Clock advancement is deterministically stubbed over `Date.now`.',
    },
    histories: {
        arbitrary: configHistoryArb,
        states: configScenarios,
        fixedSeeds: SEEDS,
        runs: 25,
        constructed: configScenarios.map((scenario) => ({
            name: scenario,
            enters: [scenario],
            build: () => ({ scenario, createsPerMinute: 2, elapsedMs: 60_000 }),
        })),
    },
    reached: (history) => [history.scenario],
    model: buildConfigModel,
    async driver(history, observe) {
        const svcMod = await loadServiceModule(observe)
        if (!svcMod) return
        switch (history.scenario) {
            case 'config-validation':
                await driveConfigValidation(svcMod, observe)
                return
            case 'limits-validation':
                await driveLimitsValidation(svcMod, observe)
                return
            case 'rate-limit-windows':
                await driveRateLimitWindows(svcMod, history, observe)
                return
            case 'rate-limit-sweep':
                await driveRateLimitSweep(svcMod, observe)
                return
        }
    },
    check: traceCheck('service/config-limits-and-rate-limit'),
    calibrations: [
        {
            name: 'rejects bypassing 60-second rate limit window before elapsed',
            law: 'service/config-limits-and-rate-limit',
            history: { constructed: 'rate-limit-windows' },
            corrupt: (trace) =>
                replaceAt(trace, 'windowElapsedBehavior', () => ({ beforeResetStatus: 200, atElapsedOk: true })),
        },
        {
            name: 'rejects unknown model acceptance',
            law: 'service/config-limits-and-rate-limit',
            history: { constructed: 'limits-validation' },
            corrupt: (trace) => replaceAt(trace, 'unknownModelCreate', () => ({ returned: {} })),
        },
    ],
})

oracleProperty({
    id: 'service/create-idempotency-and-hooks',
    owns: ['packages/better-feedback/src/service.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every `create` invocation, event isolation, default-deny policies, idempotency replay/conflict resolution, deferred validation, field resolvers, model validators, race recovery, hook lifecycles, and output degradation preserve accepted writes and security boundaries.',
        authority: 'service.ts (create, authorize, validateModel, before, after, result)',
        limits: 'Concurrent DB insert races are simulated via `onBeforeCreate`.',
    },
    histories: {
        arbitrary: createHistoryArb,
        states: createScenarios,
        fixedSeeds: SEEDS,
        runs: 25,
        constructed: createScenarios.map((scenario) => ({
            name: scenario,
            enters: [scenario],
            build: () => ({ scenario, replayAllow: scenario === 'idempotency-replay' }),
        })),
    },
    reached: (history) => [history.scenario],
    model: buildCreateModel,
    async driver(history, observe) {
        const svcMod = await loadServiceModule(observe)
        if (!svcMod) return
        switch (history.scenario) {
            case 'auth-isolation':
                await driveAuthIsolation(svcMod, observe)
                return
            case 'idempotency-replay':
                await driveIdempotencyReplay(svcMod, history, observe)
                return
            case 'resolve-validate':
                await driveResolveValidate(svcMod, observe)
                return
            case 'race-hooks-output':
                await driveRaceHooksOutput(svcMod, observe)
                return
        }
    },
    check: traceCheck('service/create-idempotency-and-hooks'),
    calibrations: [
        {
            name: 'rejects failing output serialization triggering error instead of failed output degradation',
            law: 'service/create-idempotency-and-hooks',
            history: { constructed: 'race-hooks-output' },
            corrupt: (trace) => replaceAt(trace, 'outputPresentFailureDegradesToFailed', () => ({ threw: 'APIError' })),
        },
        {
            name: 'rejects replayed response leaking full record',
            law: 'service/create-idempotency-and-hooks',
            history: { constructed: 'idempotency-replay' },
            corrupt: (trace) =>
                replaceAt(trace, 'replayWithDefaultsAndUndefinedIgnored', (v) =>
                    typeof v === 'object' && v !== null
                        ? {
                              ...(v as Record<string, unknown>),
                              replayResult: { accepted: true, replayed: true, leaksSecret: true },
                          }
                        : v,
                ),
        },
    ],
})

oracleProperty({
    id: 'service/read-list-and-mutations',
    owns: ['packages/better-feedback/src/service.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every `read`, `list`, and `mutate` (`update`/`transition`/`delete`) call, policies, bounded declarative scopes, revision checks, atomic conditional updates, no-op short-circuits, hook ordering, and after-hook error isolation hold.',
        authority: 'service.ts (read, list, scope, mutate, revision)',
        limits: 'Concurrent mutation races are simulated via `onBeforeIncrementOne` and `onBeforeConsumeOne`.',
    },
    histories: {
        arbitrary: mutationHistoryArb,
        states: mutationScenarios,
        fixedSeeds: SEEDS,
        runs: 25,
        constructed: mutationScenarios.map((scenario) => ({
            name: scenario,
            enters: [scenario],
            build: () => ({ scenario, serial: scenario === 'read-and-list-scope' }),
        })),
    },
    reached: (history) => [history.scenario],
    model: buildMutationModel,
    async driver(history, observe) {
        const svcMod = await loadServiceModule(observe)
        if (!svcMod) return
        switch (history.scenario) {
            case 'read-and-list-scope':
                await driveReadAndListScope(svcMod, history, observe)
                return
            case 'update-and-transition':
                await driveUpdateAndTransition(svcMod, observe)
                return
            case 'delete-and-conflicts':
                await driveDeleteAndConflicts(svcMod, observe)
                return
            case 'hook-failures-and-noop':
                await driveHookFailuresAndNoop(svcMod, observe)
                return
        }
    },
    check: traceCheck('service/read-list-and-mutations'),
    calibrations: [
        {
            name: 'rejects firing hooks on no-op transition',
            law: 'service/read-list-and-mutations',
            history: { constructed: 'update-and-transition' },
            corrupt: (trace) =>
                replaceAt(trace, 'noopTransitionSkipsHooksAndPreservesRevision', (v) =>
                    typeof v === 'object' && v !== null ? { ...(v as Record<string, unknown>), hooksRan: 1 } : v,
                ),
        },
        {
            name: 'rejects allowing concurrent delete race to succeed',
            law: 'service/read-list-and-mutations',
            history: { constructed: 'delete-and-conflicts' },
            corrupt: (trace) =>
                replaceAt(trace, 'deleteSuccessAndConcurrentConsumeOneRace409', (v) =>
                    typeof v === 'object' && v !== null ? { ...(v as Record<string, unknown>), raceStatus: 200 } : v,
                ),
        },
    ],
})
