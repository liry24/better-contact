/*
This oracle owns wire transport constants and route regex (`packages/better-feedback/src/wire.ts`), server-side
Date-path collection, wildcard coalescing, limit degradation, and CORS header merging (`response.ts`),
client URL matching and Date revival (`client-response.ts`), and `feedbackClient()` fetch interception (`client.ts`).

```ts
const body = feedbackResponse(ctx, payload)
const parsed = parseFeedbackResponse(JSON.stringify(body), ctx.responseHeaders.get(feedbackDateHeader))
isFeedbackRequest('https://app.example/api/auth/feedback/list///', 'https://app.example/api/auth//') // → true
```

A naive `JSON.parse` leaves ISO Date strings as strings, while a generic reviver turns user text containing ISO
timestamps into `Date` instances. Only explicit metadata paths under `x-better-feedback-date-paths` revive dates,
multiple trailing slashes normalize on both URL and `baseURL`, and oversized responses degrade accepted mutations
(`record: null, output: 'failed'`) while rejecting oversized reads (`500 FEEDBACK_OUTPUT`).

The laws.
1. `wire/constants-and-feedback-response`: `wire.ts` exposes `x-better-feedback-date-paths`, depth/path/header
   limits (32/512/8192), unsafe key guards, and route matching; `feedbackResponse` collects finite Dates,
   coalesces compatible array paths to `*`, preserves ISO strings, escapes non-ASCII path keys, merges
   `access-control-expose-headers` case-insensitively, rejects invalid objects/limits/getters/sparse arrays,
   and degrades oversized single or bulk mutation results cleanly without throwing away committed writes.
2. `client/request-matching-parse-and-plugin`: `isFeedbackRequest` matches native and model-scoped routes with
   multi-slash normalization across browser/SSR/relative/cross-origin boundaries; `parseFeedbackResponse`
   validates every path before reviving any property and preserves `Date` round-trips; `feedbackClient` declares
   all 7 `pathMethods`, rewrites feedback requests to `POST` with `{}` default JSON body when nullish, and
   attaches `jsonParser` only on ok feedback responses.

How the oracle knows.
Independent reference functions compute expected Date metadata headers, degraded mutation payloads, request
matching booleans, parsed outputs, and mutated request/response state from generated histories.

Limits.
Client hooks are driven with stubbed BetterFetch request/response descriptors and stubbed `globalThis.location`.
*/
import { oracleProperty } from '@tanstack/oracles'
import { vi } from 'vitest'

import {
    errorClass,
    fc,
    outcome,
    replaceAt,
    SEEDS,
    serializeValue,
    settled,
    traceCheck,
    weighted,
    type Arbitrary,
    type Entry,
    type Observe,
} from './support'

type WireModule = typeof import('../../packages/better-feedback/src/wire')
type ResponseModule = typeof import('../../packages/better-feedback/src/response')
type ClientResponseModule = typeof import('../../packages/better-feedback/src/client-response')
type ClientModule = typeof import('../../packages/better-feedback/src/client')

async function loadModules(observe: Observe): Promise<
    | {
          wire: WireModule
          response: ResponseModule
          clientResponse: ClientResponseModule
          client: ClientModule
      }
    | undefined
> {
    try {
        const [wire, response, clientResponse, client] = await Promise.all([
            import('../../packages/better-feedback/src/wire'),
            import('../../packages/better-feedback/src/response'),
            import('../../packages/better-feedback/src/client-response'),
            import('../../packages/better-feedback/src/client'),
        ])
        return { wire, response, clientResponse, client }
    } catch (error) {
        observe('module load', { threw: errorClass(error) })
        return undefined
    }
}

const ISO = '2026-10-05T01:02:03.123Z'
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

type ResponseScenario =
    | 'roundtrip-nested'
    | 'non-ascii-key'
    | 'wildcard-compat-and-hetero'
    | 'wide-260'
    | 'nested-arr-ok'
    | 'nested-non-arr'
    | 'nested-arr-bad-leaf'
    | 'hetero-arr'
    | 'inherited-proto-key'
    | 'undef-prop'
    | 'missing-prop'
    | 'numeric-tuple'
    | 'bad-leaf-str'
    | 'dag-shared'
    | 'cyclic-obj'
    | 'top-date'
    | 'nan-date'
    | 'custom-tojson-date'
    | 'non-finite-num'
    | 'non-plain-proto'
    | 'hidden-prop'
    | 'sparse-array'
    | 'undef-in-array'
    | 'sparse-expando'
    | 'array-star-key'
    | 'unsafe-prop-with-date'
    | 'depth-32'
    | 'depth-33'
    | 'paths-512-ok'
    | 'paths-513'
    | 'header-exact-8192-ok'
    | 'header-over-8192'
    | 'nodes-exact-100k'
    | 'nodes-over-100k'
    | 'single-mutation-overflow'
    | 'single-mutation-with-results-overflow'
    | 'bulk-mutation-overflow'
    | 'bulk-edge-items-overflow'
    | 'non-array-results-overflow'
    | 'cors-merge-upper'
    | 'cors-dedupe-lower'
    | 'null-proto-and-undefined'

type WireHistory =
    | {
          readonly op: 'response'
          readonly scenario: ResponseScenario
          readonly secondNullable: boolean
      }
    | {
          readonly op: 'wire-check'
          readonly path: string
          readonly valueKind: 'obj' | 'null' | 'prim' | 'arr'
      }

const RESPONSE_SCENARIOS: readonly ResponseScenario[] = [
    'roundtrip-nested',
    'non-ascii-key',
    'wildcard-compat-and-hetero',
    'wide-260',
    'nested-arr-ok',
    'nested-non-arr',
    'nested-arr-bad-leaf',
    'hetero-arr',
    'inherited-proto-key',
    'undef-prop',
    'missing-prop',
    'numeric-tuple',
    'bad-leaf-str',
    'dag-shared',
    'cyclic-obj',
    'top-date',
    'nan-date',
    'custom-tojson-date',
    'non-finite-num',
    'non-plain-proto',
    'hidden-prop',
    'sparse-array',
    'undef-in-array',
    'sparse-expando',
    'array-star-key',
    'unsafe-prop-with-date',
    'depth-32',
    'depth-33',
    'paths-512-ok',
    'paths-513',
    'header-exact-8192-ok',
    'header-over-8192',
    'nodes-exact-100k',
    'nodes-over-100k',
    'single-mutation-overflow',
    'single-mutation-with-results-overflow',
    'bulk-mutation-overflow',
    'bulk-edge-items-overflow',
    'non-array-results-overflow',
    'cors-merge-upper',
    'cors-dedupe-lower',
    'null-proto-and-undefined',
]

const wireArbitrary: Arbitrary<WireHistory> = weighted(
    [
        7,
        fc.record({
            op: fc.constant('response' as const),
            scenario: fc.constantFrom(...RESPONSE_SCENARIOS),
            secondNullable: fc.boolean(),
        }),
    ],
    [
        2,
        fc.record({
            op: fc.constant('wire-check' as const),
            path: fc.constantFrom(
                '/feedback/create',
                '/feedback/my-ticket/list',
                '/feedback/maintain',
                '/feedback/create/extra',
                '/feedback/My_Model/read',
                '/sign-in/email',
            ),
            valueKind: fc.constantFrom('obj' as const, 'null' as const, 'prim' as const, 'arr' as const),
        }),
    ],
)

function buildNestedObj(depth: number, leaf: unknown): Record<string, unknown> {
    let cur: unknown = leaf
    for (let i = 0; i < depth - 1; i++) cur = { k: cur }
    return { k: cur }
}

const exact100kArray = Array.from({ length: 99_998 }, () => 1)
const over100kArray = Array.from({ length: 99_999 }, () => 1)

function makeLargeDates(count: number, keyLen = 4, exactPrefix = false): Record<string, Date> {
    const dt = new Date(ISO)
    if (exactPrefix) return { ['a'.repeat(keyLen)]: dt }
    const entries: [string, Date][] = []
    for (let i = 0; i < count; i++) {
        entries.push([`k${i}${'x'.repeat(keyLen)}`, dt])
    }
    return Object.fromEntries(entries)
}

function buildScenarioInput(h: Extract<WireHistory, { op: 'response' }>): {
    payload: object
    existingExpose?: string
} {
    const dt = new Date(ISO)
    switch (h.scenario) {
        case 'roundtrip-nested':
            return {
                payload: {
                    model: 'feedback',
                    records: [
                        { id: '1', createdAt: dt, text: ISO, extra: h.secondNullable ? undefined : dt },
                        { id: '2', createdAt: dt, text: 'ok', extra: h.secondNullable ? null : dt },
                    ],
                },
            }
        case 'non-ascii-key':
            return { payload: { 作成日時: dt, label: ISO } }
        case 'wildcard-compat-and-hetero':
            return {
                payload: {
                    records: [
                        { at: dt, onlyFirst: dt, nested: { d: dt } },
                        { at: null, onlyFirst: 'not-date', nested: 'scalar' },
                    ],
                    tupleDates: [{ x: dt }, { x: dt }],
                    tupleMixed: [
                        [dt, 'str'],
                        [dt, 'str'],
                    ],
                    heteroArr: [{ at: dt }, [dt]],
                },
            }
        case 'wide-260':
            return { payload: { records: Array.from({ length: 260 }, () => ({ at: dt })) } }
        case 'nested-arr-ok':
            return { payload: { matrix: [[{ at: dt }, { at: null }], [{ at: dt }]] } }
        case 'nested-non-arr':
            return { payload: { matrix: [[{ at: dt }], 'scalar'] } }
        case 'nested-arr-bad-leaf':
            return { payload: { matrix: [[{ at: dt }], ['bad']] } }
        case 'hetero-arr':
            return { payload: { items: [{ at: dt }, [dt]] } }
        case 'inherited-proto-key':
            return { payload: { items: [{ toString: dt }, {}] } }
        case 'undef-prop':
            return { payload: { items: [{ at: dt }, { at: undefined }] } }
        case 'missing-prop':
            return { payload: { items: [{ at: dt }, {}] } }
        case 'numeric-tuple':
            return { payload: { items: [[dt], [dt]] } }
        case 'bad-leaf-str':
            return { payload: { items: [{ at: dt }, { at: ISO }] } }
        case 'dag-shared': {
            const shared = { at: dt }
            return { payload: { a: shared, b: shared } }
        }
        case 'cyclic-obj': {
            const c: Record<string, unknown> = { at: dt }
            c.self = c
            return { payload: c }
        }
        case 'top-date':
            return { payload: dt }
        case 'nan-date':
            return { payload: { at: new Date(Number.NaN) } }
        case 'custom-tojson-date': {
            const forged = new Date(ISO)
            forged.toJSON = () => 'forged'
            return { payload: { at: forged } }
        }
        case 'non-finite-num':
            return { payload: { n: Number.POSITIVE_INFINITY } }
        case 'non-plain-proto':
            return { payload: { m: new Map([['a', 1]]) } }
        case 'hidden-prop': {
            const obj = Object.defineProperty<Record<string, unknown>>({}, 'hidden', { enumerable: false, value: 1 })
            return { payload: { obj } }
        }
        case 'sparse-array':
            return { payload: { arr: Array<unknown>(2) } }
        case 'undef-in-array':
            return { payload: { arr: [undefined] } }
        case 'sparse-expando': {
            const arr = [1] as unknown as Record<string, unknown>
            arr.expando = 1
            return { payload: { arr } }
        }
        case 'array-star-key':
            return { payload: { '*': dt } }
        case 'unsafe-prop-with-date': {
            const unsafe = JSON.parse('{"__proto__":{}}') as Record<string, Record<string, unknown>>
            unsafe.__proto__!.at = dt
            return { payload: unsafe }
        }
        case 'depth-32':
            return { payload: buildNestedObj(32, dt) }
        case 'depth-33':
            return { payload: buildNestedObj(33, dt) }
        case 'paths-512-ok':
            return { payload: makeLargeDates(512, 0) }
        case 'paths-513':
            return { payload: makeLargeDates(513, 0) }
        case 'header-exact-8192-ok':
            return { payload: makeLargeDates(1, 8170, true) }
        case 'header-over-8192':
            return { payload: makeLargeDates(1, 8171, true) }
        case 'nodes-exact-100k':
            return { payload: { arr: exact100kArray } }
        case 'nodes-over-100k':
            return { payload: { arr: over100kArray } }
        case 'single-mutation-overflow':
            return {
                payload: {
                    model: 'feedback',
                    id: 'id_1',
                    revision: 1,
                    record: makeLargeDates(200, 35),
                    output: 'ok',
                    hooks: { status: 'skipped', failed: [] },
                    changed: true,
                },
            }
        case 'single-mutation-with-results-overflow':
            return {
                payload: {
                    model: 'feedback',
                    id: 'id_1',
                    revision: 1,
                    record: makeLargeDates(200, 35),
                    output: 'ok',
                    results: [],
                    hooks: { status: 'skipped', failed: [] },
                    changed: true,
                },
            }
        case 'bulk-mutation-overflow':
            return {
                payload: {
                    results: [
                        {
                            status: 'success',
                            result: {
                                model: 'feedback',
                                id: 'id_1',
                                revision: 1,
                                record: makeLargeDates(200, 35),
                                output: 'ok',
                                hooks: { status: 'skipped', failed: [] },
                                changed: true,
                            },
                        },
                        { status: 'failed', id: 'missing', error: { code: 'FEEDBACK_NOT_FOUND', message: 'no' } },
                        { status: 'success', result: { deleted: true, hooks: { status: 'skipped', failed: [] } } },
                    ],
                },
            }
        case 'bulk-edge-items-overflow':
            return {
                payload: {
                    results: [
                        null,
                        { status: 'failed', result: { record: { at: dt }, output: 'ok' } },
                        { status: 'success', result: 'prim' },
                        { status: 'success', result: { record: { at: dt } } },
                        { status: 'success', result: { output: 'ok' } },
                        {
                            status: 'success',
                            result: {
                                model: 'feedback',
                                id: 'id_1',
                                revision: 1,
                                record: makeLargeDates(200, 35),
                                output: 'ok',
                                hooks: { status: 'skipped', failed: [] },
                                changed: true,
                            },
                        },
                    ],
                },
            }
        case 'non-array-results-overflow':
            return {
                payload: {
                    results: 'not-an-array',
                    extra: makeLargeDates(200, 35),
                },
            }
        case 'cors-merge-upper':
            return { payload: { at: dt }, existingExpose: 'x-one, x-two' }
        case 'cors-dedupe-lower':
            return { payload: { at: dt }, existingExpose: 'X-Better-Feedback-Date-Paths, x-other' }
        case 'null-proto-and-undefined': {
            const np = Object.create(null) as Record<string, unknown>
            np.at = dt
            np.ignored = undefined
            return { payload: np }
        }
        default:
            throw new Error(`Unhandled response scenario: ${String(h.scenario)}`)
    }
}

function refFeedbackPath(path: string): boolean {
    return /^\/feedback\/(?:[a-z][a-z0-9-]*\/)?(?:create|read|list|update|transition|delete|bulk)$/u.test(path)
}

function refIsCompatible(target: unknown, path: readonly string[], index = 0): boolean {
    if (index === path.length) {
        return target === null || target === undefined || (target instanceof Date && Number.isFinite(target.getTime()))
    }
    const key = path[index]!
    if (key === '*') return Array.isArray(target) && target.every((item) => refIsCompatible(item, path, index + 1))
    if (target === null || typeof target !== 'object') return false
    if (Array.isArray(target) && !/^(?:0|[1-9]\d*)$/u.test(key)) return false
    if (!Object.hasOwn(target, key) || (target as Record<string, unknown>)[key] === undefined) return true
    return refIsCompatible((target as Record<string, unknown>)[key], path, index + 1)
}

function refDateMetadata(value: unknown): string {
    const ancestors = new Set<object>()
    let nodes = 0
    function collect(cur: unknown, depth: number): string[][] {
        if (++nodes > 100_000 || depth > 32) throw new Error('limit')
        if (cur instanceof Date) {
            if (depth === 0 || !Number.isFinite(cur.getTime()) || cur.toJSON !== Date.prototype.toJSON) {
                throw new Error('bad date')
            }
            return [[]]
        }
        if (cur === null || cur === undefined || typeof cur === 'string' || typeof cur === 'boolean') return []
        if (typeof cur === 'number' && Number.isFinite(cur)) return []
        if (
            typeof cur !== 'object' ||
            ancestors.has(cur) ||
            (!Array.isArray(cur) && ![null, Object.prototype].includes(Object.getPrototypeOf(cur)))
        ) {
            throw new Error('bad obj')
        }
        const ownKeys = Reflect.ownKeys(cur)
        if (ownKeys.length !== (Array.isArray(cur) ? cur.length + 1 : Object.keys(cur).length)) {
            throw new Error('extra props')
        }
        ancestors.add(cur)
        try {
            if (!Array.isArray(cur)) {
                const paths: string[][] = []
                for (const [k, child] of Object.entries(cur)) {
                    const cp = collect(child, depth + 1)
                    if (cp.length && (UNSAFE_KEYS.has(k) || k === '*')) throw new Error('unsafe')
                    for (const p of cp) paths.push([k, ...p])
                }
                return paths
            }
            const entries: { key: string; paths: string[][] }[] = []
            for (let i = 0; i < cur.length; i++) {
                if (cur[i] === undefined) throw new Error('bad arr')
                entries.push({ key: String(i), paths: collect(cur[i], depth + 1) })
            }
            const checked = new Set<string>()
            const merged = new Map<string, string[]>()
            for (const { paths } of entries) {
                for (const p of paths) {
                    const id = JSON.stringify(p)
                    if (checked.has(id)) continue
                    checked.add(id)
                    if (cur.every((item) => refIsCompatible(item, p))) merged.set(id, p)
                }
            }
            return [
                ...[...merged.values()].map((p) => ['*', ...p]),
                ...entries.flatMap(({ key, paths }) =>
                    paths.filter((p) => !merged.has(JSON.stringify(p))).map((p) => [key, ...p]),
                ),
            ]
        } finally {
            ancestors.delete(cur)
        }
    }
    const paths = collect(value, 0)
    if (paths.length > 512) throw new Error('paths')
    const encoded = JSON.stringify({ v: 1, paths }).replace(/[^\x20-\x7e]/gu, (ch) =>
        ch
            .split('')
            .map((u) => `\\u${u.charCodeAt(0).toString(16).padStart(4, '0')}`)
            .join(''),
    )
    if (encoded.length > 8192) throw new Error('header')
    return encoded
}

function refFeedbackResponse(payload: object, existingExpose?: string): unknown {
    let header: string
    let out: unknown = payload
    try {
        header = refDateMetadata(payload)
    } catch {
        const rec = payload as Record<string, unknown>
        if (Object.hasOwn(rec, 'record') && Object.hasOwn(rec, 'output')) {
            out = { ...rec, record: null, output: 'failed' }
        } else if ('results' in rec && Array.isArray(rec.results)) {
            out = {
                ...rec,
                results: rec.results.map((item: unknown) => {
                    if (!item || typeof item !== 'object') return item
                    const e = item as Record<string, unknown>
                    if (e.status !== 'success') return item
                    const r = e.result as Record<string, unknown> | undefined
                    if (r && typeof r === 'object' && Object.hasOwn(r, 'record') && Object.hasOwn(r, 'output')) {
                        return { ...e, result: { ...r, record: null, output: 'failed' } }
                    }
                    return item
                }),
            }
        } else {
            return {
                threw: 'APIError',
                statusCode: 500,
                code: 'FEEDBACK_OUTPUT',
                message: 'Feedback output exceeds supported transport limits; reduce the page size',
            }
        }
        header = refDateMetadata(out)
    }
    const expose = existingExpose
        ? existingExpose
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
        : []
    if (!expose.some((s) => s.toLowerCase() === 'x-better-feedback-date-paths')) {
        expose.push('x-better-feedback-date-paths')
    }
    return {
        returned: {
            out: serializeValue(out),
            dateHeader: header,
            exposeHeader: expose.join(', '),
        },
    }
}

function reachWire(h: WireHistory): string[] {
    if (h.op === 'wire-check') return ['wire-constants']
    if (h.scenario === 'single-mutation-overflow' || h.scenario === 'single-mutation-with-results-overflow') {
        return ['mutation-degraded']
    }
    if (h.scenario === 'bulk-mutation-overflow' || h.scenario === 'bulk-edge-items-overflow') {
        return ['bulk-degraded']
    }
    if (h.scenario === 'depth-32') return ['response-ok', 'depth-32-ok']
    if (
        [
            'cyclic-obj',
            'top-date',
            'nan-date',
            'custom-tojson-date',
            'non-finite-num',
            'non-plain-proto',
            'hidden-prop',
            'sparse-array',
            'undef-in-array',
            'sparse-expando',
            'array-star-key',
            'unsafe-prop-with-date',
            'depth-33',
            'paths-513',
            'header-over-8192',
            'nodes-over-100k',
            'non-array-results-overflow',
        ].includes(h.scenario)
    ) {
        return ['response-rejected']
    }
    return ['response-ok']
}

oracleProperty({
    id: 'wire/constants-and-feedback-response',
    owns: ['packages/better-feedback/src/wire.ts', 'packages/better-feedback/src/response.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every response payload and wire path check, wire constants/regex match the specification, feedbackResponse emits ASCII date metadata with wildcard coalescing and CORS header merging, rejects limit/shape violations with 500 FEEDBACK_OUTPUT, and degrades committed single or bulk mutation results cleanly.',
        authority: 'packages/better-feedback/src/wire.ts, response.ts, and test/unit/transport.test.ts',
        limits: 'Node/object limits tested via explicit boundary scenarios.',
    },
    histories: {
        arbitrary: wireArbitrary,
        states: [
            'wire-constants',
            'response-ok',
            'depth-32-ok',
            'response-rejected',
            'mutation-degraded',
            'bulk-degraded',
        ],
        runs: 70,
        fixedSeeds: SEEDS,
        constructed: [
            {
                name: 'depth-32-ok-history',
                enters: ['response-ok', 'depth-32-ok'],
                build: (): WireHistory => ({ op: 'response', scenario: 'depth-32', secondNullable: false }),
            },
            {
                name: 'single-mutation-degraded',
                enters: ['mutation-degraded'],
                build: (): WireHistory => ({
                    op: 'response',
                    scenario: 'single-mutation-overflow',
                    secondNullable: false,
                }),
            },
            {
                name: 'bulk-mutation-degraded',
                enters: ['bulk-degraded'],
                build: (): WireHistory => ({
                    op: 'response',
                    scenario: 'bulk-mutation-overflow',
                    secondNullable: false,
                }),
            },
            {
                name: 'read-overflow-rejected',
                enters: ['response-rejected'],
                build: (): WireHistory => ({ op: 'response', scenario: 'header-over-8192', secondNullable: false }),
            },
            {
                name: 'wire-check-path',
                enters: ['wire-constants'],
                build: (): WireHistory => ({ op: 'wire-check', path: '/feedback/my-ticket/list', valueKind: 'obj' }),
            },
            {
                name: 'wildcard-compat-hetero-tuples',
                enters: ['response-ok'],
                build: (): WireHistory => ({
                    op: 'response',
                    scenario: 'wildcard-compat-and-hetero',
                    secondNullable: false,
                }),
            },
        ],
    },
    reached: reachWire,
    model: (h): readonly Entry[] => {
        if (h.op === 'wire-check') {
            return [
                [
                    'wire',
                    {
                        feedbackDateHeader: 'x-better-feedback-date-paths',
                        dateHeader: 'x-better-feedback-date-paths',
                        dateHeaderLimit: 8192,
                        dateDepthLimit: 32,
                        datePathLimit: 512,
                        unsafeKeys: ['__proto__', 'constructor', 'prototype'],
                        pathOk: refFeedbackPath(h.path),
                        objectOk: h.valueKind === 'obj' || h.valueKind === 'arr',
                    },
                ],
            ]
        }
        const { payload, existingExpose } = buildScenarioInput(h)
        return [['response', refFeedbackResponse(payload, existingExpose)]]
    },
    driver: async (h, observe) => {
        const mods = await loadModules(observe)
        if (!mods) return
        if (h.op === 'wire-check') {
            const sample = h.valueKind === 'obj' ? {} : h.valueKind === 'arr' ? [] : h.valueKind === 'null' ? null : 's'
            observe('wire', {
                feedbackDateHeader: mods.wire.feedbackDateHeader,
                dateHeader: mods.wire.dateHeader,
                dateHeaderLimit: mods.wire.dateHeaderLimit,
                dateDepthLimit: mods.wire.dateDepthLimit,
                datePathLimit: mods.wire.datePathLimit,
                unsafeKeys: [...mods.wire.unsafePathKeys],
                pathOk: mods.wire.feedbackPath(h.path),
                objectOk: mods.wire.objectValue(sample),
            })
            return
        }
        const { payload, existingExpose } = buildScenarioInput(h)
        const responseHeaders = new Headers(existingExpose ? { 'access-control-expose-headers': existingExpose } : {})
        const ctx = {
            responseHeaders,
            setHeader(name: string, value: string) {
                responseHeaders.set(name, value)
            },
        }
        observe(
            'response',
            outcome(() => {
                const out = mods.response.feedbackResponse(ctx, payload)
                return {
                    out,
                    dateHeader: responseHeaders.get(mods.wire.dateHeader),
                    exposeHeader: responseHeaders.get('access-control-expose-headers'),
                }
            }),
        )
    },
    check: traceCheck('wire/constants-and-feedback-response'),
    calibrations: [
        {
            name: 'single mutation overflow must degrade to output: failed and record: null',
            law: 'wire/constants-and-feedback-response',
            history: { constructed: 'single-mutation-degraded' },
            corrupt: (trace) => replaceAt(trace, 'response', () => ({ threw: 'APIError', statusCode: 500 })),
        },
        {
            name: 'non-mutation header overflow must throw 500 FEEDBACK_OUTPUT',
            law: 'wire/constants-and-feedback-response',
            history: { constructed: 'read-overflow-rejected' },
            corrupt: (trace) => replaceAt(trace, 'response', () => ({ returned: { out: {} } })),
        },
    ],
})

type UrlCase =
    | 'abs-trailing-slashes'
    | 'base-trailing-slashes'
    | 'rel-multi-slash'
    | 'root-base-slash'
    | 'no-base-same-origin'
    | 'no-base-cross-origin'
    | 'no-base-maintain-route'
    | 'blank-base-ok'
    | 'blank-base-with-prefix'
    | 'bad-url'
    | 'bad-base'
    | 'prefix-mismatch'
    | 'origin-match-prefix-mismatch-feedback-suffix'
    | 'maintain-route'
    | 'browser-same-origin'
    | 'browser-cross-origin'
    | 'browser-null-origin'

type ParseCase =
    | 'roundtrip-wildcard-and-nullable'
    | 'missing-null-header'
    | 'missing-empty-header'
    | 'header-non-ascii'
    | 'header-exact-8192-ok'
    | 'header-valid-json-over-8192'
    | 'header-over-8192'
    | 'header-bad-json'
    | 'header-wrong-version'
    | 'header-extra-key'
    | 'header-paths-512-ok'
    | 'header-paths-513'
    | 'header-non-array-path'
    | 'header-non-string-segment'
    | 'header-empty-path-iso-root'
    | 'header-depth-32-ok'
    | 'header-depth-33'
    | 'header-unsafe-proto'
    | 'star-non-array'
    | 'star-array-like-obj'
    | 'non-obj-step'
    | 'arr-leading-zero-index'
    | 'wildcard-mixed-obj-and-arr-non-index'
    | 'wildcard-mixed-obj-and-primitive'
    | 'arr-index-ok'
    | 'missing-key'
    | 'dup-leaf-path'
    | 'null-leaf-non-wildcard'
    | 'non-canonical-date'
    | 'non-string-date'
    | 'empty-array-star-unmatched'

type PluginCase = 'feedback-null-body' | 'feedback-existing-body' | 'non-feedback-route' | 'error-response-403'

type ClientTransportHistory =
    | { readonly op: 'match'; readonly urlCase: UrlCase }
    | { readonly op: 'parse'; readonly parseCase: ParseCase }
    | { readonly op: 'plugin'; readonly pluginCase: PluginCase }

const URL_CASES: readonly UrlCase[] = [
    'abs-trailing-slashes',
    'base-trailing-slashes',
    'rel-multi-slash',
    'root-base-slash',
    'no-base-same-origin',
    'no-base-cross-origin',
    'no-base-maintain-route',
    'blank-base-ok',
    'blank-base-with-prefix',
    'bad-url',
    'bad-base',
    'prefix-mismatch',
    'origin-match-prefix-mismatch-feedback-suffix',
    'maintain-route',
    'browser-same-origin',
    'browser-cross-origin',
    'browser-null-origin',
]

const PARSE_CASES: readonly ParseCase[] = [
    'roundtrip-wildcard-and-nullable',
    'missing-null-header',
    'missing-empty-header',
    'header-non-ascii',
    'header-exact-8192-ok',
    'header-valid-json-over-8192',
    'header-over-8192',
    'header-bad-json',
    'header-wrong-version',
    'header-extra-key',
    'header-paths-512-ok',
    'header-paths-513',
    'header-non-array-path',
    'header-non-string-segment',
    'header-empty-path-iso-root',
    'header-depth-32-ok',
    'header-depth-33',
    'header-unsafe-proto',
    'star-non-array',
    'star-array-like-obj',
    'non-obj-step',
    'arr-leading-zero-index',
    'wildcard-mixed-obj-and-arr-non-index',
    'wildcard-mixed-obj-and-primitive',
    'arr-index-ok',
    'missing-key',
    'dup-leaf-path',
    'null-leaf-non-wildcard',
    'non-canonical-date',
    'non-string-date',
    'empty-array-star-unmatched',
]

const PLUGIN_CASES: readonly PluginCase[] = [
    'feedback-null-body',
    'feedback-existing-body',
    'non-feedback-route',
    'error-response-403',
]

const clientTransportArbitrary: Arbitrary<ClientTransportHistory> = weighted(
    [4, fc.record({ op: fc.constant('match' as const), urlCase: fc.constantFrom(...URL_CASES) })],
    [5, fc.record({ op: fc.constant('parse' as const), parseCase: fc.constantFrom(...PARSE_CASES) })],
    [2, fc.record({ op: fc.constant('plugin' as const), pluginCase: fc.constantFrom(...PLUGIN_CASES) })],
)

function getUrlCaseInputs(c: UrlCase): { url: string; baseURL: string | undefined; locOrigin?: string } {
    switch (c) {
        case 'abs-trailing-slashes':
            return {
                url: 'https://example.test/custom/auth/feedback/feedback/list///',
                baseURL: 'https://example.test/custom/auth///',
            }
        case 'base-trailing-slashes':
            return { url: 'http://localhost:3000/feedback/create//', baseURL: 'http://localhost:3000///' }
        case 'rel-multi-slash':
            return { url: '/custom/auth/feedback/create//', baseURL: '/custom/auth//' }
        case 'root-base-slash':
            return { url: 'http://localhost:3000/feedback/create', baseURL: 'http://localhost:3000/' }
        case 'no-base-same-origin':
            return { url: '/api/auth/feedback/create//', baseURL: undefined }
        case 'no-base-cross-origin':
            return { url: 'https://evil.test/api/auth/feedback/create', baseURL: undefined }
        case 'no-base-maintain-route':
            return { url: '/api/auth/feedback/maintain', baseURL: undefined }
        case 'blank-base-ok':
            return { url: '/feedback/list', baseURL: '   ' }
        case 'blank-base-with-prefix':
            return { url: '/api/auth/feedback/list', baseURL: '   ' }
        case 'bad-url':
            return { url: 'http://[bad', baseURL: 'http://localhost:3000' }
        case 'bad-base':
            return { url: 'http://localhost:3000/feedback/create', baseURL: 'http://[bad' }
        case 'prefix-mismatch':
            return { url: 'https://example.test/other/feedback/create', baseURL: 'https://example.test/custom/auth' }
        case 'origin-match-prefix-mismatch-feedback-suffix':
            return {
                url: 'https://example.test/other_custom/feedback/create',
                baseURL: 'https://example.test/custom/auth',
            }
        case 'maintain-route':
            return {
                url: 'https://example.test/custom/auth/feedback/maintain',
                baseURL: 'https://example.test/custom/auth',
            }
        case 'browser-same-origin':
            return {
                url: 'https://app.example/auth/feedback/list///',
                baseURL: '/auth//',
                locOrigin: 'https://app.example',
            }
        case 'browser-cross-origin':
            return {
                url: 'https://evil.example/auth/feedback/list',
                baseURL: '/auth',
                locOrigin: 'https://app.example',
            }
        case 'browser-null-origin':
            return { url: '/api/auth/feedback/create', baseURL: undefined, locOrigin: 'null' }
        default:
            throw new Error(`Unhandled URL case: ${String(c)}`)
    }
}

function refIsFeedbackRequest(url: string, baseURL: string | undefined, locOrigin?: string): boolean {
    const hasOrigin = typeof locOrigin === 'string' && locOrigin !== 'null'
    const origin = hasOrigin ? locOrigin : 'http://feedback.invalid'
    let target: URL
    try {
        target = new URL(url, origin)
    } catch {
        return false
    }
    const pathname = target.pathname.replace(/\/+$/u, '')
    if (baseURL !== undefined && baseURL.trim() !== '') {
        let base: URL
        try {
            base = new URL(baseURL.trim(), origin)
        } catch {
            return false
        }
        const prefix = base.pathname.replace(/\/+$/u, '')
        return (
            target.origin === base.origin &&
            pathname.startsWith(`${prefix}/`) &&
            refFeedbackPath(pathname.slice(prefix.length))
        )
    }
    if (target.origin !== origin) return false
    const index = pathname.lastIndexOf('/feedback/')
    return index >= 0 && refFeedbackPath(pathname.slice(index))
}

function getParseInputs(c: ParseCase): { text: string; header: string | null } {
    const okBody = JSON.stringify({ records: [{ at: ISO }, { at: null, sub: ISO }], text: ISO })
    switch (c) {
        case 'roundtrip-wildcard-and-nullable':
            return {
                text: JSON.stringify({
                    records: [
                        { at: ISO, sub: { d: ISO } },
                        { at: null, sub: {} },
                    ],
                    text: ISO,
                }),
                header: JSON.stringify({
                    v: 1,
                    paths: [
                        ['records', '*', 'at'],
                        ['records', '*', 'sub', 'd'],
                    ],
                }),
            }
        case 'missing-null-header':
            return { text: okBody, header: null }
        case 'missing-empty-header':
            return { text: okBody, header: '' }
        case 'header-non-ascii':
            return { text: JSON.stringify({ 日時: ISO }), header: JSON.stringify({ v: 1, paths: [['日時']] }) }
        case 'header-exact-8192-ok': {
            const base = JSON.stringify({ v: 1, paths: [['at']] })
            return { text: JSON.stringify({ at: ISO }), header: base + ' '.repeat(8192 - base.length) }
        }
        case 'header-valid-json-over-8192': {
            const base = JSON.stringify({ v: 1, paths: [['at']] })
            return { text: JSON.stringify({ at: ISO }), header: base + ' '.repeat(8193 - base.length) }
        }
        case 'header-over-8192':
            return { text: okBody, header: ' '.repeat(8193) }
        case 'header-bad-json':
            return { text: okBody, header: '{' }
        case 'header-wrong-version':
            return { text: okBody, header: JSON.stringify({ v: 2, paths: [] }) }
        case 'header-extra-key':
            return { text: okBody, header: JSON.stringify({ v: 1, paths: [], extra: 1 }) }
        case 'header-paths-512-ok':
            return {
                text: JSON.stringify(Object.fromEntries(Array.from({ length: 512 }, (_, i) => [`k${i}`, ISO]))),
                header: JSON.stringify({ v: 1, paths: Array.from({ length: 512 }, (_, i) => [`k${i}`]) }),
            }
        case 'header-paths-513':
            return {
                text: okBody,
                header: JSON.stringify({ v: 1, paths: Array.from({ length: 513 }, (_, i) => [`f${i}`]) }),
            }
        case 'header-non-array-path':
            return { text: okBody, header: JSON.stringify({ v: 1, paths: ['x'] }) }
        case 'header-non-string-segment':
            return { text: okBody, header: JSON.stringify({ v: 1, paths: [[123]] }) }
        case 'header-empty-path-iso-root':
            return { text: JSON.stringify(ISO), header: JSON.stringify({ v: 1, paths: [[]] }) }
        case 'header-depth-32-ok': {
            let nested: unknown = ISO
            for (let i = 0; i < 32; i++) nested = { k: nested }
            return {
                text: JSON.stringify(nested),
                header: JSON.stringify({ v: 1, paths: [Array.from({ length: 32 }, () => 'k')] }),
            }
        }
        case 'header-depth-33':
            return { text: okBody, header: JSON.stringify({ v: 1, paths: [Array.from({ length: 33 }, () => 'k')] }) }
        case 'header-unsafe-proto':
            return {
                text: '{"__proto__":{"a":"2026-10-05T01:02:03.123Z"}}',
                header: JSON.stringify({ v: 1, paths: [['__proto__', 'a']] }),
            }
        case 'star-non-array':
            return {
                text: JSON.stringify({ records: { a: ISO } }),
                header: JSON.stringify({ v: 1, paths: [['records', '*', 'a']] }),
            }
        case 'star-array-like-obj':
            return {
                text: JSON.stringify({ records: { 0: { at: ISO }, length: 1 } }),
                header: JSON.stringify({ v: 1, paths: [['records', '*', 'at']] }),
            }
        case 'non-obj-step':
            return {
                text: JSON.stringify({ sub: 123 }),
                header: JSON.stringify({ v: 1, paths: [['sub', 'at']] }),
            }
        case 'arr-leading-zero-index':
            return { text: JSON.stringify({ arr: [ISO] }), header: JSON.stringify({ v: 1, paths: [['arr', '00']] }) }
        case 'wildcard-mixed-obj-and-arr-non-index':
            return {
                text: JSON.stringify({ items: [{ '00': ISO }, [ISO]] }),
                header: JSON.stringify({ v: 1, paths: [['items', '*', '00']] }),
            }
        case 'wildcard-mixed-obj-and-primitive':
            return {
                text: JSON.stringify({ items: [{ at: ISO }, 123] }),
                header: JSON.stringify({ v: 1, paths: [['items', '*', 'at']] }),
            }
        case 'arr-index-ok':
            return {
                text: JSON.stringify({ arr: [ISO, ISO] }),
                header: JSON.stringify({ v: 1, paths: [['arr', '1']] }),
            }
        case 'missing-key':
            return { text: JSON.stringify({ a: 1 }), header: JSON.stringify({ v: 1, paths: [['missing']] }) }
        case 'dup-leaf-path':
            return {
                text: JSON.stringify({ records: [{ at: ISO }] }),
                header: JSON.stringify({
                    v: 1,
                    paths: [
                        ['records', '*', 'at'],
                        ['records', '0', 'at'],
                    ],
                }),
            }
        case 'null-leaf-non-wildcard':
            return { text: JSON.stringify({ at: null }), header: JSON.stringify({ v: 1, paths: [['at']] }) }
        case 'non-canonical-date':
            return {
                text: JSON.stringify({ at: '2026-10-05T01:02:03Z' }),
                header: JSON.stringify({ v: 1, paths: [['at']] }),
            }
        case 'non-string-date':
            return { text: JSON.stringify({ at: 123 }), header: JSON.stringify({ v: 1, paths: [['at']] }) }
        case 'empty-array-star-unmatched':
            return {
                text: JSON.stringify({ records: [] }),
                header: JSON.stringify({ v: 1, paths: [['records', '*', 'at']] }),
            }
        default:
            throw new Error(`Unhandled parse case: ${String(c)}`)
    }
}

function refParseFeedbackResponse(text: string, header: string | null): unknown {
    if (header === null || header === '') {
        throw new Error(
            'Missing feedback date metadata (x-better-feedback-date-paths). If calling cross-origin, ensure Access-Control-Expose-Headers includes x-better-feedback-date-paths.',
        )
    }
    if (header.length > 8192 || /[^\x20-\x7e]/u.test(header))
        throw new Error('Missing or invalid feedback date metadata')
    let meta: unknown
    try {
        meta = JSON.parse(header)
    } catch {
        throw new Error('Missing or invalid feedback date metadata')
    }
    if (
        meta === null ||
        typeof meta !== 'object' ||
        (meta as Record<string, unknown>).v !== 1 ||
        Object.keys(meta).some((k) => !['v', 'paths'].includes(k)) ||
        !Array.isArray((meta as Record<string, unknown>).paths) ||
        ((meta as Record<string, unknown>).paths as unknown[]).length > 512
    ) {
        throw new Error('Missing or invalid feedback date metadata')
    }
    const root: unknown = JSON.parse(text)
    const seen = new Set<string>()
    const targets: { parent: Record<string, unknown>; key: string; date: Date }[] = []
    function visit(
        cur: unknown,
        path: readonly string[],
        idx: number,
        resolved: string[],
        parent?: Record<string, unknown>,
        nullable = false,
    ) {
        if (idx < path.length) {
            const k = path[idx]!
            if (k === '*') {
                if (cur === null || typeof cur !== 'object' || !Array.isArray(cur)) {
                    throw new Error('Missing or invalid feedback date metadata')
                }
                for (let i = 0; i < cur.length; i++) {
                    visit(
                        cur[i],
                        path,
                        idx + 1,
                        [...resolved, String(i)],
                        cur as unknown as Record<string, unknown>,
                        true,
                    )
                }
                return
            }
            if (cur === null || typeof cur !== 'object') throw new Error('Missing or invalid feedback date metadata')
            if (Array.isArray(cur) && !/^(?:0|[1-9]\d*)$/u.test(k)) {
                throw new Error('Missing or invalid feedback date metadata')
            }
            if (!Object.hasOwn(cur, k)) {
                if (nullable) return
                throw new Error('Missing or invalid feedback date metadata')
            }
            visit(
                (cur as Record<string, unknown>)[k],
                path,
                idx + 1,
                [...resolved, k],
                cur as Record<string, unknown>,
                nullable,
            )
            return
        }
        const identity = JSON.stringify(resolved)
        if (seen.has(identity)) throw new Error('Missing or invalid feedback date metadata')
        seen.add(identity)
        if (nullable && cur === null) return
        if (typeof cur !== 'string') throw new Error('Missing or invalid feedback date metadata')
        const date = new Date(cur)
        if (!Number.isFinite(date.getTime()) || date.toISOString() !== cur) {
            throw new Error('Missing or invalid feedback date metadata')
        }
        targets.push({ parent: parent!, key: resolved.at(-1)!, date })
    }
    for (const p of (meta as { paths: unknown[] }).paths) {
        if (
            !Array.isArray(p) ||
            p.length === 0 ||
            p.length > 32 ||
            !p.every((k) => typeof k === 'string' && !UNSAFE_KEYS.has(k))
        ) {
            throw new Error('Missing or invalid feedback date metadata')
        }
        const beforeCount = targets.length
        visit(root, p, 0, [])
        if (targets.length === beforeCount) throw new Error('Missing or invalid feedback date metadata')
    }
    for (const t of targets) {
        Object.defineProperty(t.parent, t.key, { value: t.date, enumerable: true, configurable: true, writable: true })
    }
    const first = targets[0]
    const desc = first ? Object.getOwnPropertyDescriptor(first.parent, first.key) : undefined
    return {
        value: root,
        descriptor: desc
            ? { enumerable: desc.enumerable, configurable: desc.configurable, writable: desc.writable }
            : null,
    }
}

function refReadFirstRevivedDescriptor(c: ParseCase, parsed: unknown): unknown {
    if (parsed === null || typeof parsed !== 'object') return null
    const rec = parsed as Record<string, unknown>
    let targetParent: object | undefined
    let targetKey = ''
    if (c === 'roundtrip-wildcard-and-nullable') {
        targetParent = (rec.records as unknown[])[0] as object
        targetKey = 'at'
    } else if (c === 'header-exact-8192-ok') {
        targetParent = rec
        targetKey = 'at'
    } else if (c === 'header-paths-512-ok') {
        targetParent = rec
        targetKey = 'k0'
    } else if (c === 'header-depth-32-ok') {
        let cur: Record<string, unknown> = rec
        for (let i = 0; i < 31; i++) cur = cur.k as Record<string, unknown>
        targetParent = cur
        targetKey = 'k'
    } else if (c === 'arr-index-ok') {
        targetParent = rec.arr as object
        targetKey = '1'
    }
    if (!targetParent) return null
    const d = Object.getOwnPropertyDescriptor(targetParent, targetKey)
    return d ? { enumerable: d.enumerable, configurable: d.configurable, writable: d.writable } : null
}

function reachClientTransport(h: ClientTransportHistory): string[] {
    if (h.op === 'match') {
        return h.urlCase === 'abs-trailing-slashes' ||
            h.urlCase === 'base-trailing-slashes' ||
            h.urlCase === 'rel-multi-slash'
            ? ['multi-slash-matched']
            : ['match-checked']
    }
    if (h.op === 'parse') {
        return [
            'roundtrip-wildcard-and-nullable',
            'header-exact-8192-ok',
            'header-paths-512-ok',
            'header-depth-32-ok',
            'arr-index-ok',
        ].includes(h.parseCase)
            ? ['parse-ok']
            : ['parse-rejected']
    }
    return ['plugin-checked']
}

oracleProperty({
    id: 'client/request-matching-parse-and-plugin',
    owns: ['packages/better-feedback/src/client-response.ts', 'packages/better-feedback/src/client.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every request URL, response payload, and feedbackClient fetch lifecycle, isFeedbackRequest strips multiple trailing slashes and enforces origin/prefix/route bounds, parseFeedbackResponse validates every path atomically before Date revival, and feedbackClient applies POST/{} defaults and ok-only jsonParser wrapping.',
        authority: 'packages/better-feedback/src/client-response.ts, client.ts, and test/unit/transport.test.ts',
        limits: 'location.origin is stubbed for browser match checks.',
    },
    histories: {
        arbitrary: clientTransportArbitrary,
        states: ['multi-slash-matched', 'match-checked', 'parse-ok', 'parse-rejected', 'plugin-checked'],
        runs: 80,
        fixedSeeds: SEEDS,
        constructed: [
            {
                name: 'multi-slash-url-and-base-match',
                enters: ['multi-slash-matched'],
                build: (): ClientTransportHistory => ({ op: 'match', urlCase: 'abs-trailing-slashes' }),
            },
            {
                name: 'maintain-route-rejected',
                enters: ['match-checked'],
                build: (): ClientTransportHistory => ({ op: 'match', urlCase: 'maintain-route' }),
            },
            {
                name: 'wildcard-and-nullable-parse',
                enters: ['parse-ok'],
                build: (): ClientTransportHistory => ({ op: 'parse', parseCase: 'roundtrip-wildcard-and-nullable' }),
            },
            {
                name: 'unsafe-proto-parse-rejected',
                enters: ['parse-rejected'],
                build: (): ClientTransportHistory => ({ op: 'parse', parseCase: 'header-unsafe-proto' }),
            },
            {
                name: 'bad-json-header-rejected',
                enters: ['parse-rejected'],
                build: (): ClientTransportHistory => ({ op: 'parse', parseCase: 'header-bad-json' }),
            },
            {
                name: 'non-string-date-rejected',
                enters: ['parse-rejected'],
                build: (): ClientTransportHistory => ({ op: 'parse', parseCase: 'non-string-date' }),
            },
            {
                name: 'plugin-null-body-post',
                enters: ['plugin-checked'],
                build: (): ClientTransportHistory => ({ op: 'plugin', pluginCase: 'feedback-null-body' }),
            },
        ],
    },
    reached: reachClientTransport,
    model: (h): readonly Entry[] => {
        if (h.op === 'match') {
            const { url, baseURL, locOrigin } = getUrlCaseInputs(h.urlCase)
            return [['match', { returned: refIsFeedbackRequest(url, baseURL, locOrigin) }]]
        }
        if (h.op === 'parse') {
            const { text, header } = getParseInputs(h.parseCase)
            return [['parse', outcome(() => refParseFeedbackResponse(text, header))]]
        }
        const pathMethods = {
            '/feedback/create': 'POST',
            '/feedback/read': 'POST',
            '/feedback/list': 'POST',
            '/feedback/update': 'POST',
            '/feedback/transition': 'POST',
            '/feedback/delete': 'POST',
            '/feedback/bulk': 'POST',
        }
        const basePlugin = {
            id: 'feedback',
            hasInferMarker: true,
            fetchPluginId: 'feedback-methods',
            fetchPluginName: 'Feedback endpoint transport',
            dateHeader: 'x-better-feedback-date-paths',
            pathMethods,
        }
        if (h.pluginCase === 'feedback-null-body') {
            return [
                [
                    'plugin',
                    {
                        returned: {
                            ...basePlugin,
                            method: 'POST',
                            body: '{}',
                            contentType: 'application/json',
                            revivedDate: { dateIso: ISO },
                        },
                    },
                ],
            ]
        }
        if (h.pluginCase === 'feedback-existing-body') {
            return [
                [
                    'plugin',
                    {
                        returned: {
                            ...basePlugin,
                            method: 'POST',
                            body: '{"a":1}',
                            contentType: 'text/plain',
                            revivedDate: { dateIso: ISO },
                        },
                    },
                ],
            ]
        }
        return [
            [
                'plugin',
                {
                    returned: {
                        ...basePlugin,
                        method: h.pluginCase === 'error-response-403' ? 'POST' : 'GET',
                        body: h.pluginCase === 'error-response-403' ? '{}' : null,
                        contentType: h.pluginCase === 'error-response-403' ? 'application/json' : null,
                        revivedDate: null,
                    },
                },
            ],
        ]
    },
    driver: async (h, observe) => {
        const mods = await loadModules(observe)
        if (!mods) return
        if (h.op === 'match') {
            const { url, baseURL, locOrigin } = getUrlCaseInputs(h.urlCase)
            try {
                if (locOrigin !== undefined) vi.stubGlobal('location', { origin: locOrigin })
                observe(
                    'match',
                    outcome(() => mods.clientResponse.isFeedbackRequest(url, baseURL)),
                )
            } finally {
                vi.unstubAllGlobals()
            }
            return
        }
        if (h.op === 'parse') {
            const { text, header } = getParseInputs(h.parseCase)
            observe(
                'parse',
                outcome(() => {
                    const value = mods.clientResponse.parseFeedbackResponse(text, header)
                    return { value, descriptor: refReadFirstRevivedDescriptor(h.parseCase, value) }
                }),
            )
            return
        }
        observe(
            'plugin',
            await settled(async () => {
                const plugin = mods.client.feedbackClient()
                const fp = plugin.fetchPlugins![0]!
                const req: {
                    url: string
                    baseURL: string
                    method: string
                    body: unknown
                    headers: Headers
                    jsonParser?: (text: string) => unknown
                } = {
                    url:
                        h.pluginCase === 'non-feedback-route'
                            ? 'http://localhost:3000/api/auth/get-session'
                            : 'http://localhost:3000/api/auth/feedback/list',
                    baseURL: 'http://localhost:3000/api/auth',
                    method: 'GET',
                    body: h.pluginCase === 'feedback-existing-body' ? '{"a":1}' : null,
                    headers: new Headers(
                        h.pluginCase === 'feedback-existing-body' ? { 'content-type': 'text/plain' } : {},
                    ),
                }
                await fp.hooks!.onRequest!(req as never)
                const response = new Response(JSON.stringify({ at: ISO }), {
                    status: h.pluginCase === 'error-response-403' ? 403 : 200,
                    headers: {
                        [mods.client.feedbackDateHeader]: JSON.stringify({ v: 1, paths: [['at']] }),
                    },
                })
                await fp.hooks!.onResponse!({ request: req, response } as never)
                const parsed = req.jsonParser ? (req.jsonParser(JSON.stringify({ at: ISO })) as { at?: unknown }) : null
                return {
                    id: plugin.id,
                    hasInferMarker:
                        Object.hasOwn(plugin, '$InferServerPlugin') &&
                        typeof plugin.$InferServerPlugin === 'object' &&
                        plugin.$InferServerPlugin !== null,
                    fetchPluginId: fp.id,
                    fetchPluginName: fp.name,
                    dateHeader: mods.client.feedbackDateHeader,
                    pathMethods: plugin.pathMethods,
                    method: req.method,
                    body: req.body,
                    contentType: req.headers.get('content-type'),
                    revivedDate: parsed ? serializeValue(parsed.at) : null,
                }
            }),
        )
    },
    check: traceCheck('client/request-matching-parse-and-plugin'),
    calibrations: [
        {
            name: 'multiple trailing slashes must still match isFeedbackRequest',
            law: 'client/request-matching-parse-and-plugin',
            history: { constructed: 'multi-slash-url-and-base-match' },
            corrupt: (trace) => replaceAt(trace, 'match', () => ({ returned: false })),
        },
        {
            name: 'unsafe __proto__ date path must be rejected',
            law: 'client/request-matching-parse-and-plugin',
            history: { constructed: 'unsafe-proto-parse-rejected' },
            corrupt: (trace) => replaceAt(trace, 'parse', () => ({ returned: {} })),
        },
        {
            name: 'feedbackClient must normalize GET feedback request with null body to POST {}',
            law: 'client/request-matching-parse-and-plugin',
            history: { constructed: 'plugin-null-body-post' },
            corrupt: (trace) =>
                replaceAt(trace, 'plugin', (v) =>
                    v && typeof v === 'object' && 'returned' in v
                        ? { returned: { ...(v.returned as Record<string, unknown>), method: 'GET' } }
                        : v,
                ),
        },
    ],
})
