/*
This oracle owns tagged canonical serialization and SHA-256 digests (`packages/better-feedback/src/canonical.ts`)
and idempotency key validation, anonymous scope resolution, submission token hashing, and receipt lookup
(`packages/better-feedback/src/submission.ts`).

```ts
const packed = pack({ a: new Date('2026-01-01T00:00:00.000Z'), b: undefined })
const restored = unpack(packed)
const token = await submissionToken({ session }, 'ticket', key, scope)
```

Why a raw JSON round-trip breaks here: `JSON.stringify` drops `undefined` object values, collapses `Date` to
strings, and depends on key insertion order. `canonical.ts` encodes values as tagged tuples with sorted keys
up to nesting depth 32, and `submission.ts` hashes actor-bound identities separately across `user`, `anonymous`,
and `managed` scopes while cloning headers before invoking `anonymousScope`.

The laws.
1. `canonical/encode-decode-and-digest`: `pack`/`unpack` round-trips scalars, `undefined`, valid `Date`s, arrays,
   and nested plain/null-prototype objects symmetrically up to depth 32 while rejecting depth > 32, non-finite
   numbers, invalid `Date`s, non-plain objects, and malformed tagged payloads; `digest` matches SHA-256 over the
   sorted canonical UTF-8 JSON and stays invariant to object key insertion order.
2. `submission/key-scope-token-and-lookup`: `validateIdempotencyKey` accepts `[A-Za-z0-9_-]{16,128}` and rejects
   all other values with `400 FEEDBACK_IDEMPOTENCY_KEY`; `resolveAnonymousScope` returns `null` when a session
   exists or idempotency/resolver is absent and passes cloned `Headers` to `anonymousScope`; `submissionToken`
   namespaces `managed`, `user`, and `anonymous` scopes, rejects empty or >512-char anonymous/user identities
   with `403 FEEDBACK_IDEMPOTENCY_SCOPE`, and `lookupSubmission` queries `feedback_<model>` by `submissionToken`.

How the oracle knows.
Pure independent reference functions compute exact canonical tags, SHA-256 digests via WebCrypto, validation
outcomes, and adapter query traces from generated histories and compare serialized observations.

Limits.
Concurrent database insert race recovery and full `create` idempotency flow are verified in
`service-transitions.oracle.test.ts`.
*/
import { createHash } from 'node:crypto'

import { oracleProperty } from '@tanstack/oracles'

import type { FeedbackModel, FeedbackSession } from '../../packages/better-feedback/src/types'
import {
    createMemoryDb,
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

type CanonicalModule = typeof import('../../packages/better-feedback/src/canonical')
type SubmissionModule = typeof import('../../packages/better-feedback/src/submission')

async function loadModules(
    observe: Observe,
): Promise<{ canonical: CanonicalModule; submission: SubmissionModule } | undefined> {
    try {
        const [canonical, submission] = await Promise.all([
            import('../../packages/better-feedback/src/canonical'),
            import('../../packages/better-feedback/src/submission'),
        ])
        return { canonical, submission }
    } catch (error) {
        observe('module load', { threw: errorClass(error) })
        return undefined
    }
}

function sha256Hex(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex')
}

type ValueShape =
    | 'mixed-valid'
    | 'reordered-keys'
    | 'null-proto'
    | 'depth-32'
    | 'depth-33'
    | 'depth-32-obj'
    | 'depth-33-obj'
    | 'nan'
    | 'inf'
    | 'invalid-date'
    | 'non-plain'
    | 'symbol'

type MalformedPayloadKind =
    | 'bad-json'
    | 'depth-33'
    | 'depth-33-obj'
    | 'unknown-tag'
    | 'date-non-string'
    | 'bad-object-entry-type'
    | 'bad-object-entry-key'
    | 'empty-array'

type CanonicalHistory =
    | {
          readonly op: 'roundtrip'
          readonly shape: ValueShape
          readonly num: number
          readonly text: string
          readonly flag: boolean
          readonly timestampMs: number
      }
    | {
          readonly op: 'unpack-fault'
          readonly kind: MalformedPayloadKind
      }

const VALUE_SHAPES: readonly ValueShape[] = [
    'mixed-valid',
    'reordered-keys',
    'null-proto',
    'depth-32',
    'depth-33',
    'depth-32-obj',
    'depth-33-obj',
    'nan',
    'inf',
    'invalid-date',
    'non-plain',
    'symbol',
]

const MALFORMED_KINDS: readonly MalformedPayloadKind[] = [
    'bad-json',
    'depth-33',
    'depth-33-obj',
    'unknown-tag',
    'date-non-string',
    'bad-object-entry-type',
    'bad-object-entry-key',
    'empty-array',
]

const canonicalArbitrary: Arbitrary<CanonicalHistory> = weighted(
    [
        5,
        fc.record({
            op: fc.constant('roundtrip' as const),
            shape: fc.constantFrom(...VALUE_SHAPES),
            num: fc.integer({ min: -1000, max: 1000 }),
            text: fc.string({ unit: 'binary', maxLength: 12 }),
            flag: fc.boolean(),
            timestampMs: fc.integer({ min: 1_700_000_000_000, max: 1_800_000_000_000 }),
        }),
    ],
    [
        3,
        fc.record({
            op: fc.constant('unpack-fault' as const),
            kind: fc.constantFrom(...MALFORMED_KINDS),
        }),
    ],
)

function buildNestedArray(depth: number, leaf: unknown): unknown {
    let current = leaf
    for (let i = 0; i < depth; i++) current = [current]
    return current
}

function buildNestedObject(depth: number, leaf: unknown): unknown {
    let current = leaf
    for (let i = 0; i < depth; i++) current = { k: current }
    return current
}

function buildCanonicalInput(h: Extract<CanonicalHistory, { op: 'roundtrip' }>): {
    primary: unknown
    reordered?: unknown
} {
    const dt = new Date(h.timestampMs)
    switch (h.shape) {
        case 'mixed-valid':
            return {
                primary: {
                    z: [undefined, null, h.flag, h.num, h.text, dt],
                    a: { nested: undefined, flag: !h.flag },
                },
            }
        case 'reordered-keys':
            return {
                primary: { b: h.num, a: { y: h.text, x: dt }, c: undefined },
                reordered: { c: undefined, a: { x: new Date(h.timestampMs), y: h.text }, b: h.num },
            }
        case 'null-proto': {
            const obj = Object.create(null) as Record<string, unknown>
            obj.b = h.text
            obj.a = h.num
            return { primary: obj }
        }
        case 'depth-32':
            return { primary: buildNestedArray(32, h.num) }
        case 'depth-33':
            return { primary: buildNestedArray(33, h.num) }
        case 'depth-32-obj':
            return { primary: buildNestedObject(32, h.num) }
        case 'depth-33-obj':
            return { primary: buildNestedObject(33, h.num) }
        case 'nan':
            return { primary: { x: Number.NaN } }
        case 'inf':
            return { primary: { x: Number.POSITIVE_INFINITY } }
        case 'invalid-date':
            return { primary: new Date('invalid') }
        case 'non-plain':
            return { primary: new Map([['a', 1]]) }
        case 'symbol':
            return { primary: Symbol('k') }
        default:
            throw new Error(`Unhandled canonical shape: ${String(h.shape)}`)
    }
}

function buildMalformedPacked(kind: MalformedPayloadKind): string {
    switch (kind) {
        case 'bad-json':
            return '{'
        case 'depth-33': {
            let encoded: unknown = 1
            for (let i = 0; i < 33; i++) encoded = ['array', encoded]
            return JSON.stringify(encoded)
        }
        case 'depth-33-obj': {
            let encoded: unknown = 1
            for (let i = 0; i < 33; i++) encoded = ['object', ['k', encoded]]
            return JSON.stringify(encoded)
        }
        case 'unknown-tag':
            return JSON.stringify(['bogus', 1])
        case 'date-non-string':
            return JSON.stringify(['date', 12345])
        case 'bad-object-entry-type':
            return JSON.stringify(['object', 'not-an-entry'])
        case 'bad-object-entry-key':
            return JSON.stringify(['object', [42, 'val']])
        case 'empty-array':
            return JSON.stringify([])
        default:
            throw new Error(`Unhandled malformed kind: ${String(kind)}`)
    }
}

type TaggedEncoded = null | boolean | number | string | TaggedEncoded[]

function refEncode(value: unknown, depth = 0): TaggedEncoded {
    if (depth > 32) throw new Error('Feedback canonical value exceeds depth limit')
    if (value === undefined) return ['undefined']
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (value instanceof Date && Number.isFinite(value.getTime())) return ['date', value.toISOString()]
    if (Array.isArray(value)) return ['array', ...value.map((item) => refEncode(item, depth + 1))]
    if (
        value !== null &&
        typeof value === 'object' &&
        (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    ) {
        const record = value as Record<string, unknown>
        return [
            'object',
            ...Object.keys(record)
                .toSorted()
                .map((key) => [key, refEncode(record[key], depth + 1)]),
        ]
    }
    throw new Error('Unsupported feedback canonical value')
}

function refDecode(value: TaggedEncoded, depth = 0): unknown {
    if (depth > 32) throw new Error('Invalid feedback canonical value')
    if (!Array.isArray(value)) return value
    if (value[0] === 'undefined') return undefined
    if (value[0] === 'date' && typeof value[1] === 'string') return new Date(value[1])
    if (value[0] === 'array') return value.slice(1).map((item) => refDecode(item, depth + 1))
    if (value[0] === 'object') {
        return Object.fromEntries(
            value.slice(1).map((entry) => {
                if (!Array.isArray(entry) || typeof entry[0] !== 'string') {
                    throw new Error('Invalid feedback canonical value')
                }
                return [entry[0], refDecode(entry[1]!, depth + 1)]
            }),
        )
    }
    throw new Error('Invalid feedback canonical value')
}

function serializeWithUndef(value: unknown): unknown {
    if (value === undefined) return { explicitUndefined: true }
    if (value instanceof Date) return { dateIso: value.toISOString() }
    if (Array.isArray(value)) return value.map(serializeWithUndef)
    if (value !== null && typeof value === 'object') {
        const entries = Object.keys(value as Record<string, unknown>)
            .toSorted()
            .map((key) => [key, serializeWithUndef((value as Record<string, unknown>)[key])] as const)
        return Object.fromEntries(entries)
    }
    return value
}

function reachCanonical(h: CanonicalHistory): string[] {
    if (h.op === 'unpack-fault') return ['unpack-rejected']
    if (h.shape === 'depth-32' || h.shape === 'depth-32-obj') return ['roundtrip-ok', 'depth-32-ok']
    if (h.shape === 'reordered-keys') return ['roundtrip-ok', 'order-invariant']
    if (
        h.shape === 'depth-33' ||
        h.shape === 'depth-33-obj' ||
        h.shape === 'nan' ||
        h.shape === 'inf' ||
        h.shape === 'invalid-date' ||
        h.shape === 'non-plain' ||
        h.shape === 'symbol'
    ) {
        return ['encode-rejected']
    }
    return ['roundtrip-ok']
}

oracleProperty({
    id: 'canonical/encode-decode-and-digest',
    owns: ['packages/better-feedback/src/canonical.ts'],
    law: {
        statement:
            'For every JS value, pack/unpack round-trips scalars, undefined, finite Dates, arrays, and plain/null-prototype objects up to depth 32, rejects unsupported/over-depth values and invalid tagged payloads, and produces key-order-invariant SHA-256 digests.',
        authority: 'packages/better-feedback/src/canonical.ts and test/integration/idempotency.test.ts',
        limits: 'Single-value recursive depth checked up to depth 33.',
    },
    histories: {
        arbitrary: canonicalArbitrary,
        states: ['roundtrip-ok', 'depth-32-ok', 'order-invariant', 'encode-rejected', 'unpack-rejected'],
        runs: 60,
        fixedSeeds: SEEDS,
        constructed: [
            {
                name: 'depth-32-accepted',
                enters: ['roundtrip-ok', 'depth-32-ok'],
                build: (b): CanonicalHistory => ({
                    op: 'roundtrip',
                    shape: 'depth-32',
                    num: b.op === 'roundtrip' ? b.num : 1,
                    text: 'ok',
                    flag: true,
                    timestampMs: 1_750_000_000_000,
                }),
            },
            {
                name: 'reordered-keys-same-digest',
                enters: ['roundtrip-ok', 'order-invariant'],
                build: (): CanonicalHistory => ({
                    op: 'roundtrip',
                    shape: 'reordered-keys',
                    num: 42,
                    text: 'hello',
                    flag: true,
                    timestampMs: 1_750_000_000_000,
                }),
            },
            {
                name: 'depth-33-rejected',
                enters: ['encode-rejected'],
                build: (): CanonicalHistory => ({
                    op: 'roundtrip',
                    shape: 'depth-33',
                    num: 1,
                    text: 'x',
                    flag: false,
                    timestampMs: 1_750_000_000_000,
                }),
            },
            {
                name: 'unpack-unknown-tag-rejected',
                enters: ['unpack-rejected'],
                build: (): CanonicalHistory => ({ op: 'unpack-fault', kind: 'unknown-tag' }),
            },
        ],
    },
    reached: reachCanonical,
    model: (h): readonly Entry[] => {
        if (h.op === 'unpack-fault') {
            const raw = buildMalformedPacked(h.kind)
            try {
                const decoded = refDecode(JSON.parse(raw) as TaggedEncoded)
                return [['unpack', { returned: serializeWithUndef(decoded) }]]
            } catch (error) {
                return [
                    [
                        'unpack',
                        { threw: errorClass(error), message: error instanceof Error ? error.message : String(error) },
                    ],
                ]
            }
        }
        const { primary, reordered } = buildCanonicalInput(h)
        let packRes: unknown
        try {
            const packed = JSON.stringify(refEncode(primary))
            const unpacked = refDecode(JSON.parse(packed) as TaggedEncoded)
            const hex = sha256Hex(packed)
            const reorderedMatch =
                reordered !== undefined ? sha256Hex(JSON.stringify(refEncode(reordered))) === hex : true
            packRes = {
                returned: {
                    packed,
                    unpacked: serializeWithUndef(unpacked),
                    digest: hex,
                    reorderedMatch,
                },
            }
        } catch (error) {
            packRes = { threw: errorClass(error), message: error instanceof Error ? error.message : String(error) }
        }
        return [['canonical', packRes]]
    },
    driver: async (h, observe) => {
        const mods = await loadModules(observe)
        if (!mods) return
        if (h.op === 'unpack-fault') {
            const raw = buildMalformedPacked(h.kind)
            try {
                const out = mods.canonical.unpack(raw)
                observe('unpack', { returned: serializeWithUndef(out) })
            } catch (error) {
                observe('unpack', {
                    threw: errorClass(error),
                    message: error instanceof Error ? error.message : String(error),
                })
            }
            return
        }
        const { primary, reordered } = buildCanonicalInput(h)
        try {
            const packed = mods.canonical.pack(primary)
            const unpacked = mods.canonical.unpack(packed)
            const digestHex = await mods.canonical.digest(primary)
            const reorderedMatch =
                reordered !== undefined ? (await mods.canonical.digest(reordered)) === digestHex : true
            observe('canonical', {
                returned: {
                    packed,
                    unpacked: serializeWithUndef(unpacked),
                    digest: digestHex,
                    reorderedMatch,
                },
            })
        } catch (error) {
            observe('canonical', {
                threw: errorClass(error),
                message: error instanceof Error ? error.message : String(error),
            })
        }
    },
    check: traceCheck('canonical/encode-decode-and-digest'),
    calibrations: [
        {
            name: 'depth-33 must throw instead of succeeding',
            law: 'canonical/encode-decode-and-digest',
            history: { constructed: 'depth-33-rejected' },
            corrupt: (trace) => replaceAt(trace, 'canonical', () => ({ returned: {} })),
        },
        {
            name: 'reordered keys must keep same digest',
            law: 'canonical/encode-decode-and-digest',
            history: { constructed: 'reordered-keys-same-digest' },
            corrupt: (trace) =>
                replaceAt(trace, 'canonical', (v) =>
                    v && typeof v === 'object' && 'returned' in v
                        ? { returned: { ...(v.returned as Record<string, unknown>), reorderedMatch: false } }
                        : v,
                ),
        },
    ],
})

type KeyKind = 'valid-min' | 'valid-max' | 'too-short' | 'too-long' | 'bad-char' | 'non-string'
type ScopeMode = 'has-session' | 'idempotency-disabled' | 'no-resolver' | 'returns-value' | 'returns-undefined'
type TokenMode =
    | 'managed'
    | 'managed-null-user'
    | 'user'
    | 'anon-valid'
    | 'anon-null'
    | 'anon-empty'
    | 'anon-512'
    | 'anon-513'

type SubmissionHistory =
    | { readonly op: 'key'; readonly kind: KeyKind }
    | { readonly op: 'scope'; readonly mode: ScopeMode; readonly model: string }
    | { readonly op: 'token'; readonly mode: TokenMode; readonly model: string; readonly keySeed: string }
    | { readonly op: 'lookup'; readonly model: string; readonly present: boolean }

const KEY_KINDS: readonly KeyKind[] = ['valid-min', 'valid-max', 'too-short', 'too-long', 'bad-char', 'non-string']
const SCOPE_MODES: readonly ScopeMode[] = [
    'has-session',
    'idempotency-disabled',
    'no-resolver',
    'returns-value',
    'returns-undefined',
]
const TOKEN_MODES: readonly TokenMode[] = [
    'managed',
    'managed-null-user',
    'user',
    'anon-valid',
    'anon-null',
    'anon-empty',
    'anon-512',
    'anon-513',
]

const submissionArbitrary: Arbitrary<SubmissionHistory> = weighted(
    [3, fc.record({ op: fc.constant('key' as const), kind: fc.constantFrom(...KEY_KINDS) })],
    [
        3,
        fc.record({
            op: fc.constant('scope' as const),
            mode: fc.constantFrom(...SCOPE_MODES),
            model: fc.constantFrom('feedback', 'ticket'),
        }),
    ],
    [
        4,
        fc.record({
            op: fc.constant('token' as const),
            mode: fc.constantFrom(...TOKEN_MODES),
            model: fc.constantFrom('feedback', 'ticket'),
            keySeed: fc.constantFrom('valid_key_000001', 'valid-key-000002'),
        }),
    ],
    [
        2,
        fc.record({
            op: fc.constant('lookup' as const),
            model: fc.constantFrom('feedback', 'ticket'),
            present: fc.boolean(),
        }),
    ],
)

function buildKeyInput(kind: KeyKind): unknown {
    switch (kind) {
        case 'valid-min':
            return 'a'.repeat(16)
        case 'valid-max':
            return 'Z9_-'.repeat(32)
        case 'too-short':
            return 'a'.repeat(15)
        case 'too-long':
            return 'a'.repeat(129)
        case 'bad-char':
            return 'valid-prefix-char!'
        case 'non-string':
            return 123456
        default:
            throw new Error(`Unhandled key kind: ${String(kind)}`)
    }
}

function makeFakeSession(id: string): NonNullable<FeedbackSession> {
    return {
        user: {
            id,
            createdAt: new Date(1_700_000_000_000),
            updatedAt: new Date(1_700_000_000_000),
            email: `${id}@example.com`,
            emailVerified: true,
            name: id,
        },
        session: {
            id: `sess_${id}`,
            createdAt: new Date(1_700_000_000_000),
            updatedAt: new Date(1_700_000_000_000),
            userId: id,
            expiresAt: new Date(1_800_000_000_000),
            token: `tok_${id}`,
        },
    }
}

function reachSubmission(h: SubmissionHistory): string[] {
    if (h.op === 'key') {
        return h.kind === 'valid-min' || h.kind === 'valid-max' ? ['key-accepted'] : ['key-rejected']
    }
    if (h.op === 'scope') {
        return h.mode === 'returns-value' ? ['scope-resolved'] : ['scope-null']
    }
    if (h.op === 'token') {
        if (h.mode === 'anon-null' || h.mode === 'anon-empty' || h.mode === 'anon-513') return ['token-rejected']
        if (h.mode === 'managed' || h.mode === 'managed-null-user') return ['token-managed']
        if (h.mode === 'user') return ['token-user']
        return ['token-anon']
    }
    return h.present ? ['lookup-hit'] : ['lookup-miss']
}

oracleProperty({
    id: 'submission/key-scope-token-and-lookup',
    owns: ['packages/better-feedback/src/submission.ts'],
    law: {
        statement:
            'For every submission key, actor scope, token, and lookup operation, validateIdempotencyKey enforces [A-Za-z0-9_-]{16,128}, resolveAnonymousScope clones headers and skips authenticated/unconfigured models, submissionToken partitions managed/user/anonymous namespaces and rejects missing or >512-byte scopes with 403, and lookupSubmission queries feedback_<model>.',
        authority: 'packages/better-feedback/src/submission.ts and test/integration/idempotency.test.ts',
        limits: 'Uses in-memory DBAdapter for lookupSubmission queries.',
    },
    histories: {
        arbitrary: submissionArbitrary,
        states: [
            'key-accepted',
            'key-rejected',
            'scope-resolved',
            'scope-null',
            'token-managed',
            'token-user',
            'token-anon',
            'token-rejected',
            'lookup-hit',
            'lookup-miss',
        ],
        runs: 70,
        fixedSeeds: SEEDS,
        constructed: [
            {
                name: 'key-min-accepted',
                enters: ['key-accepted'],
                build: (): SubmissionHistory => ({ op: 'key', kind: 'valid-min' }),
            },
            {
                name: 'key-too-long-rejected',
                enters: ['key-rejected'],
                build: (): SubmissionHistory => ({ op: 'key', kind: 'too-long' }),
            },
            {
                name: 'scope-resolved-clones-headers',
                enters: ['scope-resolved'],
                build: (): SubmissionHistory => ({ op: 'scope', mode: 'returns-value', model: 'ticket' }),
            },
            {
                name: 'scope-null-with-session',
                enters: ['scope-null'],
                build: (): SubmissionHistory => ({ op: 'scope', mode: 'has-session', model: 'ticket' }),
            },
            {
                name: 'token-anon-512-ok',
                enters: ['token-anon'],
                build: (): SubmissionHistory => ({
                    op: 'token',
                    mode: 'anon-512',
                    model: 'feedback',
                    keySeed: 'valid_key_000001',
                }),
            },
            {
                name: 'token-anon-513-rejected',
                enters: ['token-rejected'],
                build: (): SubmissionHistory => ({
                    op: 'token',
                    mode: 'anon-513',
                    model: 'feedback',
                    keySeed: 'valid_key_000001',
                }),
            },
            {
                name: 'token-managed-null-user',
                enters: ['token-managed'],
                build: (): SubmissionHistory => ({
                    op: 'token',
                    mode: 'managed-null-user',
                    model: 'feedback',
                    keySeed: 'valid-key-000002',
                }),
            },
            {
                name: 'token-user-scope',
                enters: ['token-user'],
                build: (): SubmissionHistory => ({
                    op: 'token',
                    mode: 'user',
                    model: 'feedback',
                    keySeed: 'valid_key_000001',
                }),
            },
            {
                name: 'lookup-hit-row',
                enters: ['lookup-hit'],
                build: (): SubmissionHistory => ({ op: 'lookup', model: 'feedback', present: true }),
            },
            {
                name: 'lookup-miss-null',
                enters: ['lookup-miss'],
                build: (): SubmissionHistory => ({ op: 'lookup', model: 'feedback', present: false }),
            },
        ],
    },
    reached: reachSubmission,
    model: (h): readonly Entry[] => {
        if (h.op === 'key') {
            const key = buildKeyInput(h.kind)
            const valid = typeof key === 'string' && /^[A-Za-z0-9_-]{16,128}$/u.test(key)
            return [
                [
                    'key',
                    valid
                        ? { returned: key }
                        : {
                              threw: 'APIError',
                              statusCode: 400,
                              code: 'FEEDBACK_IDEMPOTENCY_KEY',
                              message:
                                  'Use a 16–128 character submission key containing letters, numbers, hyphens or underscores',
                          },
                ],
            ]
        }
        if (h.op === 'scope') {
            const result = h.mode === 'returns-value' ? `${h.model}:scope-1` : null
            return [['scope', { returned: { scope: result, headerMutated: false } }]]
        }
        if (h.op === 'token') {
            if (h.mode === 'managed' || h.mode === 'managed-null-user') {
                const uid = h.mode === 'managed' ? 'u_managed' : null
                const tok = `v1:${sha256Hex(JSON.stringify(refEncode(['feedback-token-v1', h.model, 'managed', uid, h.keySeed])))}`
                const diffKeyTok = `v1:${sha256Hex(JSON.stringify(refEncode(['feedback-token-v1', h.model, 'user', 'u_managed', h.keySeed])))}`
                return [
                    [
                        'token',
                        { returned: { token: tok, differsFromUnquotedUser: uid === null || tok !== diffKeyTok } },
                    ],
                ]
            }
            const anon =
                h.mode === 'anon-valid'
                    ? 'anon-1'
                    : h.mode === 'anon-512'
                      ? 'x'.repeat(512)
                      : h.mode === 'anon-513'
                        ? 'x'.repeat(513)
                        : h.mode === 'anon-empty'
                          ? ''
                          : null
            const identity = h.mode === 'user' ? 'user-1' : anon
            if (typeof identity !== 'string' || !identity.length || identity.length > 512) {
                return [
                    [
                        'token',
                        {
                            threw: 'APIError',
                            statusCode: 403,
                            code: 'FEEDBACK_IDEMPOTENCY_SCOPE',
                            message:
                                'Protected anonymous creation requires a configured, verified application identity',
                        },
                    ],
                ]
            }
            const tag = h.mode === 'user' ? 'user' : 'anonymous'
            const tok = `v1:${sha256Hex(JSON.stringify(refEncode(['feedback-token-v1', h.model, tag, identity, h.keySeed])))}`
            const altTag = h.mode === 'user' ? 'anonymous' : 'user'
            const crossNamespaceTok = `v1:${sha256Hex(JSON.stringify(refEncode(['feedback-token-v1', h.model, altTag, identity, h.keySeed])))}`
            return [['token', { returned: { token: tok, differsFromUnquotedUser: tok !== crossNamespaceTok } }]]
        }
        return [
            [
                'lookup',
                {
                    returned: h.present
                        ? {
                              id: 'row_1',
                              userId: null,
                              state: 'open',
                              revision: 0,
                              submissionToken: 'tok_lookup_1',
                              createdAt: serializeValue(new Date(1_700_000_000_000)),
                              updatedAt: serializeValue(new Date(1_700_000_000_000)),
                          }
                        : null,
                },
            ],
        ]
    },
    driver: async (h, observe) => {
        const mods = await loadModules(observe)
        if (!mods) return
        if (h.op === 'key') {
            observe(
                'key',
                outcome(() => mods.submission.validateIdempotencyKey(buildKeyInput(h.kind))),
            )
            return
        }
        if (h.op === 'scope') {
            const headers = new Headers({ 'x-orig': 'keep' })
            const def: FeedbackModel = {
                fields: { body: { type: 'string' } },
                states: { open: { default: true } },
                idempotency:
                    h.mode === 'idempotency-disabled'
                        ? false
                        : h.mode === 'no-resolver'
                          ? {}
                          : {
                                anonymousScope: ({ model, headers: hdrs }) => {
                                    hdrs.set('x-orig', 'mutated')
                                    return h.mode === 'returns-undefined' ? null : `${model}:scope-1`
                                },
                            },
            }
            observe(
                'scope',
                await settled(async () => {
                    const scope = await mods.submission.resolveAnonymousScope(
                        def,
                        { session: h.mode === 'has-session' ? makeFakeSession('u1') : null, headers },
                        h.model,
                    )
                    return { scope, headerMutated: headers.get('x-orig') !== 'keep' }
                }),
            )
            return
        }
        if (h.op === 'token') {
            const isManaged = h.mode === 'managed' || h.mode === 'managed-null-user'
            const actor = { session: h.mode === 'user' ? makeFakeSession('user-1') : null }
            const anon =
                h.mode === 'anon-valid'
                    ? 'anon-1'
                    : h.mode === 'anon-512'
                      ? 'x'.repeat(512)
                      : h.mode === 'anon-513'
                        ? 'x'.repeat(513)
                        : h.mode === 'anon-empty'
                          ? ''
                          : null
            const userId = h.mode === 'managed' ? 'u_managed' : h.mode === 'managed-null-user' ? null : undefined
            observe(
                'token',
                await settled(async () => {
                    const tok = isManaged
                        ? await mods.submission.submissionToken(actor, h.model, h.keySeed, anon, true, userId)
                        : await mods.submission.submissionToken(actor, h.model, h.keySeed, anon)
                    const other = isManaged
                        ? await mods.submission.submissionToken(
                              { session: makeFakeSession('u_managed') },
                              h.model,
                              h.keySeed,
                              null,
                          )
                        : await mods.submission.submissionToken(
                              { session: h.mode === 'user' ? null : makeFakeSession(anon!) },
                              h.model,
                              h.keySeed,
                              h.mode === 'user' ? 'user-1' : null,
                          )
                    return {
                        token: tok,
                        differsFromUnquotedUser: (isManaged && userId === null) || tok !== other,
                    }
                }),
            )
            return
        }
        const db = createMemoryDb()
        db.seedRow(`feedback_${h.model}`, {
            id: 'row_other',
            userId: null,
            state: 'open',
            revision: 0,
            submissionToken: 'tok_other',
            createdAt: new Date(1_699_000_000_000),
            updatedAt: new Date(1_699_000_000_000),
        })
        if (h.present) {
            db.seedRow(`feedback_${h.model}`, {
                id: 'row_1',
                userId: null,
                state: 'open',
                revision: 0,
                submissionToken: 'tok_lookup_1',
                createdAt: new Date(1_700_000_000_000),
                updatedAt: new Date(1_700_000_000_000),
            })
        }
        observe('lookup', await settled(() => mods.submission.lookupSubmission(db.adapter, h.model, 'tok_lookup_1')))
    },
    check: traceCheck('submission/key-scope-token-and-lookup'),
    calibrations: [
        {
            name: 'anon-513 must throw 403 FEEDBACK_IDEMPOTENCY_SCOPE',
            law: 'submission/key-scope-token-and-lookup',
            history: { constructed: 'token-anon-513-rejected' },
            corrupt: (trace) => replaceAt(trace, 'token', () => ({ returned: { token: 'v1:wrong' } })),
        },
        {
            name: 'key longer than 128 chars must fail validation',
            law: 'submission/key-scope-token-and-lookup',
            history: { constructed: 'key-too-long-rejected' },
            corrupt: (trace) => replaceAt(trace, 'key', () => ({ returned: 'a'.repeat(129) })),
        },
    ],
})
