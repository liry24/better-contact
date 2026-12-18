/*
This oracle owns access policy helpers (`packages/better-feedback/src/policy.ts`), HMAC anonymous scoping and Turnstile
guards (`guards.ts`), and model presets (`presets.ts`: `defineStates`, `userReference`, `publicForm`, `userInquiry`,
`ticketWorkflow`).

```ts
const scope = scopeIn('state', ['open', 'open', 'closed']) // → { where: [{ field: 'state', operator: 'in', value: ['open', 'closed'] }] }
const states = defineStates(['open', 'closed']) // → { open: { default: true }, closed: {} }
```

Access policies deny by default and never coerce truthy values (`'yes'` or `1`) as `true` in combinators,
while guards fail closed on missing/oversized tokens, timeouts, or upstream failures, and presets preserve
state/owner/staff/admin boundaries when merging defaults and overrides.

The laws.
1. `policy/scopes-roles-transitions-and-combinators`: `allowAllScope` is deeply frozen, `scopeIn` deduplicates
   or returns `false` when empty, all `feedbackPolicy` builders validate configuration inputs, check own
   properties (defeating prototype lookups), evaluate roles (`commaSeparated` vs exact/array), enforce strict
   `transitionMap` rules (with `allowNoop`), and short-circuit `all`/`any` with strict `=== true`.
2. `guards/hmac-turnstile-and-composition`: `hmacAnonymousScope` validates secret/options, honors `extract >
   cookie > ipHeader` precedence, binds model/sourceTag/userAgent into HMAC-SHA256 digests, and decodes cookies
   safely; `turnstileGuard` validates options, skips authenticated users only when `skipAuthenticated` is true,
   rejects missing/oversized tokens before network calls, forwards `remoteip`, aborts on timeout, and fails
   closed (`403 FEEDBACK_TURNSTILE`); `composeGuards` skips `undefined` entries and aborts on first failure.
3. `presets/states-references-and-models`: `defineStates` and `userReference` validate keys/duplicates/actions
   safely; `publicForm`, `userInquiry`, and `ticketWorkflow` validate options, merge schemas/lists/access, and
   enforce anonymous/owner/staff/admin/transition access policies accurately.

How the oracle knows.
Independent pure reference functions predict exact validation outcomes, frozen flags, HMAC digests via WebCrypto,
Turnstile fetch payloads/errors, merged preset structures, and evaluated access-policy results.

Limits.
Rate-limit fixed window bucketing (`rateLimitScope`) is verified in `service-transitions.oracle.test.ts`.
*/
import { createHmac } from 'node:crypto'

import { oracleProperty } from '@tanstack/oracles'
import { APIError } from 'better-auth/api'
import { vi } from 'vitest'

import type {
    FeedbackAccessContext,
    FeedbackModel,
    FeedbackOperation,
    FeedbackSession,
    StoredRecord,
} from '../../packages/better-feedback/src/types'
import {
    errorClass,
    fc,
    outcome,
    replaceAt,
    SEEDS,
    settled,
    traceCheck,
    weighted,
    type Arbitrary,
    type Entry,
    type Observe,
} from './support'

type PolicyModule = typeof import('../../packages/better-feedback/src/policy')
type GuardsModule = typeof import('../../packages/better-feedback/src/guards')
type PresetsModule = typeof import('../../packages/better-feedback/src/presets')

async function loadModules(
    observe: Observe,
): Promise<{ policy: PolicyModule; guards: GuardsModule; presets: PresetsModule } | undefined> {
    try {
        const [policy, guards, presets] = await Promise.all([
            import('../../packages/better-feedback/src/policy'),
            import('../../packages/better-feedback/src/guards'),
            import('../../packages/better-feedback/src/presets'),
        ])
        return { policy, guards, presets }
    } catch (error) {
        observe('module load', { threw: errorClass(error) })
        return undefined
    }
}

const extractHmacModelExt = ({ model, headers }: { model: string; headers: Headers }) => {
    const v = headers.get('x-ext')
    if (v === null) return null
    return v.length === 0 ? '' : `${model}:${v}`
}

const testStandardValidator = {
    '~standard': {
        version: 1,
        vendor: 'test',
        validate: (v: unknown) => ({ value: v }),
    },
} as const

function makeSess(id: string, extra: Record<string, unknown> = {}): NonNullable<FeedbackSession> {
    return {
        user: {
            id,
            createdAt: new Date(1_700_000_000_000),
            updatedAt: new Date(1_700_000_000_000),
            email: `${id}@example.com`,
            emailVerified: true,
            name: id,
            ...extra,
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

function makeRec(overrides: Partial<StoredRecord> = {}): StoredRecord {
    return {
        id: 'rec_1',
        userId: 'user_1',
        state: 'open',
        revision: 0,
        createdAt: new Date(1_700_000_000_000),
        updatedAt: new Date(1_700_000_000_000),
        ...overrides,
    }
}

function makeCtx(overrides: Partial<FeedbackAccessContext> = {}): FeedbackAccessContext {
    return {
        model: 'ticket',
        operation: 'read',
        session: makeSess('user_1'),
        record: makeRec(),
        changes: {},
        targetState: null,
        headers: new Headers(),
        ...overrides,
    }
}

type RoleMode =
    | 'no-session'
    | 'missing-field'
    | 'inherited-role'
    | 'non-string-non-array'
    | 'string-exact'
    | 'string-csv-no-flag'
    | 'string-csv-flag'
    | 'string-csv-empty-parts'
    | 'array-hit'
    | 'array-non-string'
    | 'custom-field'
    | 'empty-roles-err'
    | 'blank-role-err'
    | 'blank-role-field-err'

type TransitionCase =
    | 'valid-edge'
    | 'disallowed-edge'
    | 'noop-disallowed'
    | 'noop-allowed'
    | 'non-transition-op'
    | 'null-record'
    | 'proto-state'
    | 'bad-map-array'
    | 'bad-map-null'
    | 'bad-map-prim'
    | 'bad-targets-non-array'
    | 'bad-target-empty'
    | 'undefined-targets-skip'

type CombinatorCase =
    | 'all-short-circuit'
    | 'all-truthy-non-bool'
    | 'all-pass'
    | 'all-empty-err'
    | 'all-non-fn-err'
    | 'any-short-circuit'
    | 'any-truthy-non-bool'
    | 'any-fail'
    | 'any-empty-err'
    | 'any-non-fn-err'

type PolicyHistory =
    | { readonly op: 'scopeIn'; readonly empty: boolean; readonly numeric: boolean }
    | {
          readonly op: 'owner-and-ownList'
          readonly hasSession: boolean
          readonly emptyUserId: boolean
          readonly hasRecord: boolean
          readonly recordOwner: 'match' | 'other' | 'null' | 'inherited' | 'inherited-userId' | 'empty-match'
          readonly badField: boolean
      }
    | {
          readonly op: 'role-policies'
          readonly variant: 'role' | 'roleList' | 'staffOrOwnList'
          readonly mode: RoleMode
          readonly emptyUserId: boolean
          readonly badOwnerField: boolean
      }
    | {
          readonly op: 'whenState'
          readonly mode: 'match' | 'miss' | 'null-rec' | 'empty-err' | 'blank-err' | 'single-str'
      }
    | { readonly op: 'transitionMap'; readonly tc: TransitionCase }
    | { readonly op: 'combinators'; readonly cc: CombinatorCase }

const ROLE_MODES: readonly RoleMode[] = [
    'no-session',
    'missing-field',
    'inherited-role',
    'non-string-non-array',
    'string-exact',
    'string-csv-no-flag',
    'string-csv-flag',
    'string-csv-empty-parts',
    'array-hit',
    'array-non-string',
    'custom-field',
    'empty-roles-err',
    'blank-role-err',
    'blank-role-field-err',
]

const TRANSITION_CASES: readonly TransitionCase[] = [
    'valid-edge',
    'disallowed-edge',
    'noop-disallowed',
    'noop-allowed',
    'non-transition-op',
    'null-record',
    'proto-state',
    'bad-map-array',
    'bad-map-null',
    'bad-map-prim',
    'bad-targets-non-array',
    'bad-target-empty',
    'undefined-targets-skip',
]

const COMBINATOR_CASES: readonly CombinatorCase[] = [
    'all-short-circuit',
    'all-truthy-non-bool',
    'all-pass',
    'all-empty-err',
    'all-non-fn-err',
    'any-short-circuit',
    'any-truthy-non-bool',
    'any-fail',
    'any-empty-err',
    'any-non-fn-err',
]

const policyArbitrary: Arbitrary<PolicyHistory> = weighted(
    [2, fc.record({ op: fc.constant('scopeIn' as const), empty: fc.boolean(), numeric: fc.boolean() })],
    [
        3,
        fc.record({
            op: fc.constant('owner-and-ownList' as const),
            hasSession: fc.boolean(),
            emptyUserId: fc.boolean(),
            hasRecord: fc.boolean(),
            recordOwner: fc.constantFrom(
                'match' as const,
                'other' as const,
                'null' as const,
                'inherited' as const,
                'inherited-userId' as const,
                'empty-match' as const,
            ),
            badField: fc.boolean(),
        }),
    ],
    [
        4,
        fc.record({
            op: fc.constant('role-policies' as const),
            variant: fc.constantFrom('role' as const, 'roleList' as const, 'staffOrOwnList' as const),
            mode: fc.constantFrom(...ROLE_MODES),
            emptyUserId: fc.boolean(),
            badOwnerField: fc.boolean(),
        }),
    ],
    [
        2,
        fc.record({
            op: fc.constant('whenState' as const),
            mode: fc.constantFrom(
                'match' as const,
                'miss' as const,
                'null-rec' as const,
                'empty-err' as const,
                'blank-err' as const,
                'single-str' as const,
            ),
        }),
    ],
    [3, fc.record({ op: fc.constant('transitionMap' as const), tc: fc.constantFrom(...TRANSITION_CASES) })],
    [3, fc.record({ op: fc.constant('combinators' as const), cc: fc.constantFrom(...COMBINATOR_CASES) })],
)

function evalRoleOutcome(
    variant: 'role' | 'roleList' | 'staffOrOwnList',
    mode: RoleMode,
    emptyUserId: boolean,
    badOwnerField: boolean,
): unknown {
    if (mode === 'empty-roles-err')
        return { threw: 'Error', message: 'Feedback role policy requires at least one role' }
    if (mode === 'blank-role-err') {
        return { threw: 'Error', message: 'Feedback role policy requires non-empty string role names' }
    }
    if (mode === 'blank-role-field-err') {
        return { threw: 'Error', message: 'Feedback role field requires a non-empty field name' }
    }
    if (variant === 'staffOrOwnList' && badOwnerField) {
        return { threw: 'Error', message: 'Feedback staffOrOwnList requires a non-empty field name' }
    }
    if (mode === 'no-session') return { returned: false }
    const hasRole =
        mode === 'string-exact' || mode === 'string-csv-flag' || mode === 'array-hit' || mode === 'custom-field'
    if (variant === 'role') return { returned: hasRole }
    if (variant === 'roleList') return { returned: hasRole ? { where: [] } : false }
    if (hasRole) return { returned: { where: [] } }
    if (emptyUserId) return { returned: false }
    const expectedField =
        mode === 'missing-field' || mode === 'inherited-role' || mode === 'non-string-non-array' ? 'userId' : 'ownerId'
    return { returned: { where: [{ field: expectedField, value: 'u1' }] } }
}

function reachPolicy(h: PolicyHistory): string[] {
    if (h.op === 'scopeIn') return [h.empty ? 'scope-empty' : 'scope-deduped']
    if (h.op === 'owner-and-ownList') return [h.badField ? 'policy-config-error' : 'owner-evaluated']
    if (h.op === 'role-policies') {
        if (
            h.mode === 'empty-roles-err' ||
            h.mode === 'blank-role-err' ||
            h.mode === 'blank-role-field-err' ||
            (h.variant === 'staffOrOwnList' && h.badOwnerField)
        ) {
            return ['policy-config-error']
        }
        return ['role-evaluated']
    }
    if (h.op === 'whenState') {
        return [h.mode === 'empty-err' || h.mode === 'blank-err' ? 'policy-config-error' : 'state-evaluated']
    }
    if (h.op === 'transitionMap') {
        return [
            h.tc === 'bad-map-array' ||
            h.tc === 'bad-map-null' ||
            h.tc === 'bad-map-prim' ||
            h.tc === 'bad-targets-non-array' ||
            h.tc === 'bad-target-empty'
                ? 'policy-config-error'
                : 'transition-evaluated',
        ]
    }
    return [
        h.cc === 'all-empty-err' || h.cc === 'all-non-fn-err' || h.cc === 'any-empty-err' || h.cc === 'any-non-fn-err'
            ? 'policy-config-error'
            : 'combinator-evaluated',
    ]
}

oracleProperty({
    id: 'policy/scopes-roles-transitions-and-combinators',
    owns: ['packages/better-feedback/src/policy.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every policy builder and combinator input, allowAllScope is frozen, scopeIn deduplicates or returns false when empty, invalid builder configurations throw upfront, owner/role/whenState/transitionMap reject prototype lookups and non-matching actors, and all/any short-circuit with strict boolean true equality.',
        authority: 'packages/better-feedback/src/policy.ts and test/unit/policy-guards-presets.test.ts',
        limits: 'Pure policy evaluation over constructed access contexts.',
    },
    histories: {
        arbitrary: policyArbitrary,
        states: [
            'scope-empty',
            'scope-deduped',
            'policy-config-error',
            'owner-evaluated',
            'role-evaluated',
            'state-evaluated',
            'transition-evaluated',
            'combinator-evaluated',
        ],
        runs: 100,
        fixedSeeds: SEEDS,
        constructed: [
            {
                name: 'scope-empty-false',
                enters: ['scope-empty'],
                build: (): PolicyHistory => ({ op: 'scopeIn', empty: true, numeric: false }),
            },
            {
                name: 'scope-numeric-deduped',
                enters: ['scope-deduped'],
                build: (): PolicyHistory => ({ op: 'scopeIn', empty: false, numeric: true }),
            },
            {
                name: 'owner-inherited-toString-rejected',
                enters: ['owner-evaluated'],
                build: (): PolicyHistory => ({
                    op: 'owner-and-ownList',
                    hasSession: true,
                    emptyUserId: false,
                    hasRecord: true,
                    recordOwner: 'inherited',
                    badField: false,
                }),
            },
            {
                name: 'owner-empty-match-rejected',
                enters: ['owner-evaluated'],
                build: (): PolicyHistory => ({
                    op: 'owner-and-ownList',
                    hasSession: true,
                    emptyUserId: true,
                    hasRecord: true,
                    recordOwner: 'empty-match',
                    badField: false,
                }),
            },
            {
                name: 'owner-proto-userId-rejected',
                enters: ['owner-evaluated'],
                build: (): PolicyHistory => ({
                    op: 'owner-and-ownList',
                    hasSession: true,
                    emptyUserId: false,
                    hasRecord: true,
                    recordOwner: 'inherited-userId',
                    badField: false,
                }),
            },
            {
                name: 'staff-or-own-csv-hit',
                enters: ['role-evaluated'],
                build: (): PolicyHistory => ({
                    op: 'role-policies',
                    variant: 'staffOrOwnList',
                    mode: 'string-csv-flag',
                    emptyUserId: false,
                    badOwnerField: false,
                }),
            },
            {
                name: 'staff-or-own-no-options',
                enters: ['role-evaluated'],
                build: (): PolicyHistory => ({
                    op: 'role-policies',
                    variant: 'staffOrOwnList',
                    mode: 'missing-field',
                    emptyUserId: false,
                    badOwnerField: false,
                }),
            },
            {
                name: 'staff-or-own-no-session',
                enters: ['role-evaluated'],
                build: (): PolicyHistory => ({
                    op: 'role-policies',
                    variant: 'staffOrOwnList',
                    mode: 'no-session',
                    emptyUserId: false,
                    badOwnerField: false,
                }),
            },
            {
                name: 'role-no-session',
                enters: ['role-evaluated'],
                build: (): PolicyHistory => ({
                    op: 'role-policies',
                    variant: 'role',
                    mode: 'no-session',
                    emptyUserId: false,
                    badOwnerField: false,
                }),
            },
            {
                name: 'role-custom-field-hit',
                enters: ['role-evaluated'],
                build: (): PolicyHistory => ({
                    op: 'role-policies',
                    variant: 'role',
                    mode: 'custom-field',
                    emptyUserId: false,
                    badOwnerField: false,
                }),
            },
            {
                name: 'rolelist-custom-field-hit',
                enters: ['role-evaluated'],
                build: (): PolicyHistory => ({
                    op: 'role-policies',
                    variant: 'roleList',
                    mode: 'custom-field',
                    emptyUserId: false,
                    badOwnerField: false,
                }),
            },
            {
                name: 'role-non-string-non-array',
                enters: ['role-evaluated'],
                build: (): PolicyHistory => ({
                    op: 'role-policies',
                    variant: 'role',
                    mode: 'non-string-non-array',
                    emptyUserId: false,
                    badOwnerField: false,
                }),
            },
            {
                name: 'role-inherited-field-rejected',
                enters: ['role-evaluated'],
                build: (): PolicyHistory => ({
                    op: 'role-policies',
                    variant: 'role',
                    mode: 'inherited-role',
                    emptyUserId: false,
                    badOwnerField: false,
                }),
            },
            {
                name: 'role-blank-role-field-err',
                enters: ['policy-config-error'],
                build: (): PolicyHistory => ({
                    op: 'role-policies',
                    variant: 'role',
                    mode: 'blank-role-field-err',
                    emptyUserId: false,
                    badOwnerField: false,
                }),
            },
            {
                name: 'rolelist-blank-role-field-err',
                enters: ['policy-config-error'],
                build: (): PolicyHistory => ({
                    op: 'role-policies',
                    variant: 'roleList',
                    mode: 'blank-role-field-err',
                    emptyUserId: false,
                    badOwnerField: false,
                }),
            },
            {
                name: 'when-state-single-string',
                enters: ['state-evaluated'],
                build: (): PolicyHistory => ({ op: 'whenState', mode: 'single-str' }),
            },
            {
                name: 'transition-map-noop-allowed',
                enters: ['transition-evaluated'],
                build: (): PolicyHistory => ({ op: 'transitionMap', tc: 'noop-allowed' }),
            },
            {
                name: 'transition-map-undefined-targets-skip',
                enters: ['transition-evaluated'],
                build: (): PolicyHistory => ({ op: 'transitionMap', tc: 'undefined-targets-skip' }),
            },
            {
                name: 'combinator-all-truthy-non-bool',
                enters: ['combinator-evaluated'],
                build: (): PolicyHistory => ({ op: 'combinators', cc: 'all-truthy-non-bool' }),
            },
            {
                name: 'policy-bad-map-error',
                enters: ['policy-config-error'],
                build: (): PolicyHistory => ({ op: 'transitionMap', tc: 'bad-map-array' }),
            },
            {
                name: 'policy-bad-map-null-error',
                enters: ['policy-config-error'],
                build: (): PolicyHistory => ({ op: 'transitionMap', tc: 'bad-map-null' }),
            },
            {
                name: 'policy-bad-map-prim-error',
                enters: ['policy-config-error'],
                build: (): PolicyHistory => ({ op: 'transitionMap', tc: 'bad-map-prim' }),
            },
        ],
    },
    reached: reachPolicy,
    model: (h): readonly Entry[] => {
        if (h.op === 'scopeIn') {
            return [
                [
                    'scopeIn',
                    {
                        allowAllFrozen: true,
                        allowWhereFrozen: true,
                        res: h.empty
                            ? false
                            : { where: [{ field: 'f', operator: 'in', value: h.numeric ? [1, 2] : ['a', 'b'] }] },
                    },
                ],
            ]
        }
        if (h.op === 'owner-and-ownList') {
            if (h.badField) {
                return [
                    [
                        'owner',
                        {
                            owner: { threw: 'Error', message: 'Feedback owner requires a non-empty field name' },
                            ownList: { threw: 'Error', message: 'Feedback ownList requires a non-empty field name' },
                        },
                    ],
                ]
            }
            const uid = h.recordOwner === 'empty-match' || h.emptyUserId ? '' : 'u1'
            const ownListField = h.recordOwner === 'inherited' ? 'toString' : 'userId'
            const ownerAllowed = h.hasSession && uid.length > 0 && h.hasRecord && h.recordOwner === 'match'
            const ownListRes = h.hasSession && uid.length > 0 ? { where: [{ field: ownListField, value: uid }] } : false
            return [
                [
                    'owner',
                    {
                        anyone: true,
                        authenticated: h.hasSession,
                        owner: { returned: ownerAllowed },
                        ownList: { returned: ownListRes },
                    },
                ],
            ]
        }
        if (h.op === 'role-policies') {
            return [['role', evalRoleOutcome(h.variant, h.mode, h.emptyUserId, h.badOwnerField)]]
        }
        if (h.op === 'whenState') {
            if (h.mode === 'empty-err') {
                return [
                    ['whenState', { threw: 'Error', message: 'Feedback whenState policy requires at least one state' }],
                ]
            }
            if (h.mode === 'blank-err') {
                return [
                    [
                        'whenState',
                        { threw: 'Error', message: 'Feedback whenState policy requires non-empty string states' },
                    ],
                ]
            }
            return [['whenState', { returned: h.mode === 'match' || h.mode === 'single-str' }]]
        }
        if (h.op === 'transitionMap') {
            switch (h.tc) {
                case 'bad-map-array':
                case 'bad-map-null':
                case 'bad-map-prim':
                    return [
                        [
                            'transitionMap',
                            { threw: 'Error', message: 'Feedback transitionMap requires a state transition object' },
                        ],
                    ]
                case 'bad-targets-non-array':
                    return [
                        [
                            'transitionMap',
                            { threw: 'Error', message: 'Feedback transitionMap targets for "open" must be an array' },
                        ],
                    ]
                case 'bad-target-empty':
                    return [
                        [
                            'transitionMap',
                            {
                                threw: 'Error',
                                message: 'Feedback transitionMap targets for "open" must be non-empty strings',
                            },
                        ],
                    ]
                case 'valid-edge':
                case 'noop-allowed':
                    return [['transitionMap', { returned: true }]]
                default:
                    return [['transitionMap', { returned: false }]]
            }
        }
        switch (h.cc) {
            case 'all-short-circuit':
                return [['combinator', { returned: { allowed: false, secondCalled: false } }]]
            case 'all-truthy-non-bool':
                return [['combinator', { returned: { allowed: false, secondCalled: false } }]]
            case 'all-pass':
                return [['combinator', { returned: { allowed: true, secondCalled: true } }]]
            case 'all-empty-err':
            case 'all-non-fn-err':
                return [
                    [
                        'combinator',
                        {
                            threw: 'Error',
                            message: 'Feedback all policy combinator requires at least one policy function',
                        },
                    ],
                ]
            case 'any-short-circuit':
                return [['combinator', { returned: { allowed: true, secondCalled: false } }]]
            case 'any-truthy-non-bool':
                return [['combinator', { returned: { allowed: false, secondCalled: true } }]]
            case 'any-fail':
                return [['combinator', { returned: { allowed: false, secondCalled: true } }]]
            case 'any-empty-err':
            case 'any-non-fn-err':
                return [
                    [
                        'combinator',
                        {
                            threw: 'Error',
                            message: 'Feedback any policy combinator requires at least one policy function',
                        },
                    ],
                ]
            default:
                throw new Error(`Unhandled combinator case: ${String(h.cc)}`)
        }
    },
    driver: async (h, observe) => {
        const mods = await loadModules(observe)
        if (!mods) return
        const { allowAllScope, feedbackPolicy, scopeIn } = mods.policy
        if (h.op === 'scopeIn') {
            const res = h.empty ? scopeIn('f', []) : h.numeric ? scopeIn('f', [1, 2, 1]) : scopeIn('f', ['a', 'b', 'a'])
            observe('scopeIn', {
                allowAllFrozen: Object.isFrozen(allowAllScope),
                allowWhereFrozen: Object.isFrozen(allowAllScope.where),
                res,
            })
            return
        }
        if (h.op === 'owner-and-ownList') {
            const uid = h.recordOwner === 'empty-match' || h.emptyUserId ? '' : 'u1'
            const sess = h.hasSession ? makeSess(uid) : null
            const rec = !h.hasRecord
                ? null
                : h.recordOwner === 'inherited-userId'
                  ? Object.assign(Object.create({ userId: 'u1' }) as StoredRecord, {
                        id: 'rec_1',
                        state: 'open',
                        revision: 0,
                        createdAt: new Date(1_700_000_000_000),
                        updatedAt: new Date(1_700_000_000_000),
                    })
                  : makeRec({
                        userId:
                            h.recordOwner === 'match'
                                ? 'u1'
                                : h.recordOwner === 'empty-match'
                                  ? ''
                                  : h.recordOwner === 'other'
                                    ? 'u2'
                                    : null,
                    })
            const field = h.badField ? '   ' : h.recordOwner === 'inherited' ? 'toString' : 'userId'
            const ctx = makeCtx({ session: sess, record: rec })
            if (h.badField) {
                observe('owner', {
                    owner: outcome(() => feedbackPolicy.owner(field)),
                    ownList: outcome(() => feedbackPolicy.ownList(field)),
                })
                return
            }
            observe('owner', {
                anyone: feedbackPolicy.anyone()(ctx),
                authenticated: feedbackPolicy.authenticated()(ctx),
                owner: outcome(() => feedbackPolicy.owner(field)(ctx)),
                ownList: outcome(() => feedbackPolicy.ownList(field)(ctx)),
            })
            return
        }
        if (h.op === 'role-policies') {
            observe(
                'role',
                outcome(() => {
                    const roles: string | string[] =
                        h.mode === 'empty-roles-err'
                            ? []
                            : h.mode === 'blank-role-err'
                              ? ['   ']
                              : h.mode === 'custom-field'
                                ? 'mod'
                                : ['mod', 'admin']
                    const rawOpts = {
                        ...(h.mode === 'blank-role-field-err'
                            ? { roleField: ' ' }
                            : h.mode === 'custom-field'
                              ? { roleField: 'roles' }
                              : {}),
                        ...(h.mode === 'string-csv-flag' || h.mode === 'string-csv-empty-parts'
                            ? { commaSeparated: true }
                            : {}),
                        ...(h.variant === 'staffOrOwnList' &&
                        (h.badOwnerField ||
                            (h.mode !== 'missing-field' &&
                                h.mode !== 'inherited-role' &&
                                h.mode !== 'non-string-non-array' &&
                                h.mode !== 'no-session'))
                            ? { ownerField: h.badOwnerField ? ' ' : 'ownerId' }
                            : {}),
                    }
                    const opts = Object.keys(rawOpts).length > 0 ? rawOpts : undefined
                    const fn =
                        h.variant === 'role'
                            ? feedbackPolicy.role(roles, opts)
                            : h.variant === 'roleList'
                              ? feedbackPolicy.roleList(roles, opts)
                              : feedbackPolicy.staffOrOwnList(roles, opts)
                    const extra: Record<string, unknown> =
                        h.mode === 'missing-field' || h.mode === 'inherited-role'
                            ? {}
                            : h.mode === 'non-string-non-array'
                              ? { role: 42 }
                              : h.mode === 'string-exact'
                                ? { role: 'mod' }
                                : h.mode === 'string-csv-no-flag' || h.mode === 'string-csv-flag'
                                  ? { role: 'user, mod' }
                                  : h.mode === 'string-csv-empty-parts'
                                    ? { role: ', , viewer' }
                                    : h.mode === 'array-hit'
                                      ? { role: ['admin'] }
                                      : h.mode === 'array-non-string'
                                        ? { role: [42] }
                                        : { roles: 'mod' }
                    let sess = h.mode === 'no-session' ? null : makeSess(h.emptyUserId ? '' : 'u1', extra)
                    if (sess && h.mode === 'inherited-role') {
                        const proto = { role: 'mod' }
                        const inheritedUser = Object.assign(Object.create(proto) as typeof sess.user, sess.user)
                        sess = { ...sess, user: inheritedUser }
                    }
                    return fn(makeCtx({ session: sess }))
                }),
            )
            return
        }
        if (h.op === 'whenState') {
            observe(
                'whenState',
                outcome(() => {
                    const p =
                        h.mode === 'empty-err'
                            ? feedbackPolicy.whenState([])
                            : h.mode === 'blank-err'
                              ? feedbackPolicy.whenState([''])
                              : h.mode === 'single-str'
                                ? feedbackPolicy.whenState('open')
                                : feedbackPolicy.whenState(['open', 'reopened'])
                    return p(
                        makeCtx({
                            record:
                                h.mode === 'null-rec'
                                    ? null
                                    : makeRec({ state: h.mode === 'miss' ? 'closed' : 'open' }),
                        }),
                    )
                }),
            )
            return
        }
        if (h.op === 'transitionMap') {
            observe(
                'transitionMap',
                outcome(() => {
                    const mapInput: unknown =
                        h.tc === 'bad-map-array'
                            ? []
                            : h.tc === 'bad-map-null'
                              ? null
                              : h.tc === 'bad-map-prim'
                                ? 'bad'
                                : h.tc === 'bad-targets-non-array'
                                  ? { open: 'closed' }
                                  : h.tc === 'bad-target-empty'
                                    ? { open: [''] }
                                    : h.tc === 'undefined-targets-skip'
                                      ? { open: undefined }
                                      : { open: ['closed'] }
                    const p = feedbackPolicy.transitionMap(
                        mapInput as Record<string, readonly string[]>,
                        h.tc === 'noop-allowed' ? { allowNoop: true } : undefined,
                    )
                    const op: FeedbackOperation = h.tc === 'non-transition-op' ? 'update' : 'transition'
                    const fromState = h.tc === 'proto-state' ? 'constructor' : 'open'
                    const toState =
                        h.tc === 'valid-edge'
                            ? 'closed'
                            : h.tc === 'disallowed-edge' || h.tc === 'undefined-targets-skip'
                              ? 'archived'
                              : h.tc === 'proto-state'
                                ? 'toString'
                                : 'open'
                    return p(
                        makeCtx({
                            operation: op,
                            record: h.tc === 'null-record' ? null : makeRec({ state: fromState }),
                            targetState: toState,
                        }),
                    )
                }),
            )
            return
        }
        observe(
            'combinator',
            await settled(async () => {
                if (h.cc === 'all-empty-err') return (feedbackPolicy.all as (...args: unknown[]) => unknown)()
                if (h.cc === 'all-non-fn-err') return (feedbackPolicy.all as (...args: unknown[]) => unknown)('bad')
                if (h.cc === 'any-empty-err') return (feedbackPolicy.any as (...args: unknown[]) => unknown)()
                if (h.cc === 'any-non-fn-err') return (feedbackPolicy.any as (...args: unknown[]) => unknown)('bad')
                let secondCalled = false
                const second = () => {
                    secondCalled = true
                    return h.cc !== 'any-fail' && h.cc !== 'any-truthy-non-bool'
                }
                const first = () => {
                    if (h.cc === 'all-truthy-non-bool' || h.cc === 'any-truthy-non-bool') {
                        return 'yes' as unknown as boolean
                    }
                    return h.cc === 'all-pass' || h.cc === 'any-short-circuit'
                }
                const fn = h.cc.startsWith('all-')
                    ? feedbackPolicy.all(first, second)
                    : feedbackPolicy.any(first, second)
                const allowed = await fn(makeCtx())
                return { allowed, secondCalled }
            }),
        )
    },
    check: traceCheck('policy/scopes-roles-transitions-and-combinators'),
    calibrations: [
        {
            name: 'inherited toString property on record must never pass owner policy',
            law: 'policy/scopes-roles-transitions-and-combinators',
            history: { constructed: 'owner-inherited-toString-rejected' },
            corrupt: (trace) =>
                replaceAt(trace, 'owner', (v) => ({ ...(v as Record<string, unknown>), owner: { returned: true } })),
        },
        {
            name: 'truthy non-boolean return must fail strict all combinator',
            law: 'policy/scopes-roles-transitions-and-combinators',
            history: { constructed: 'combinator-all-truthy-non-bool' },
            corrupt: (trace) =>
                replaceAt(trace, 'combinator', () => ({ returned: { allowed: true, secondCalled: true } })),
        },
    ],
})

type HmacScenario =
    | 'valid-extract'
    | 'valid-extract-no-ip'
    | 'extract-empty-fallback-cookie'
    | 'valid-cookie-encoded'
    | 'valid-cookie-malformed-percent'
    | 'cookie-no-match'
    | 'valid-xff-ua'
    | 'whitespace-ip'
    | 'valid-custom-ip-uint8-secret'
    | 'none-matched'
    | 'short-secret-err'
    | 'blank-cookie-err'
    | 'blank-ip-err'
    | 'bad-extract-err'
    | 'no-source-err'

type TurnstileScenario =
    | 'skip-authenticated'
    | 'anon-with-skip-authenticated'
    | 'auth-without-skip-authenticated'
    | 'missing-token'
    | 'exact-max-token-ok'
    | 'min-max-token-ok'
    | 'oversized-token'
    | 'http-502'
    | 'http-502-with-success-json'
    | 'success-false'
    | 'body-non-object'
    | 'body-prim-err'
    | 'body-missing-success'
    | 'fetch-throws-raw'
    | 'fetch-throws-api-error'
    | 'timeout-abort'
    | 'success-with-remoteip'
    | 'success-no-remoteip'
    | 'bad-secret-err'
    | 'bad-timeout-err'
    | 'bad-timeout-nan-err'
    | 'bad-timeout-str-err'
    | 'bad-max-token-err'
    | 'bad-header-err'
    | 'bad-header-non-str-err'
    | 'bad-ip-header-err'
    | 'bad-verify-url-err'
    | 'bad-protocol-err'

type GuardHistory =
    | { readonly op: 'hmac'; readonly scenario: HmacScenario }
    | { readonly op: 'turnstile'; readonly scenario: TurnstileScenario }
    | { readonly op: 'compose'; readonly stopAtSecond: boolean }

const HMAC_SCENARIOS: readonly HmacScenario[] = [
    'valid-extract',
    'valid-extract-no-ip',
    'extract-empty-fallback-cookie',
    'valid-cookie-encoded',
    'valid-cookie-malformed-percent',
    'cookie-no-match',
    'valid-xff-ua',
    'whitespace-ip',
    'valid-custom-ip-uint8-secret',
    'none-matched',
    'short-secret-err',
    'blank-cookie-err',
    'blank-ip-err',
    'bad-extract-err',
    'no-source-err',
]

const TURNSTILE_SCENARIOS: readonly TurnstileScenario[] = [
    'skip-authenticated',
    'anon-with-skip-authenticated',
    'auth-without-skip-authenticated',
    'missing-token',
    'exact-max-token-ok',
    'min-max-token-ok',
    'oversized-token',
    'http-502',
    'http-502-with-success-json',
    'success-false',
    'body-non-object',
    'body-prim-err',
    'body-missing-success',
    'fetch-throws-raw',
    'fetch-throws-api-error',
    'timeout-abort',
    'success-with-remoteip',
    'success-no-remoteip',
    'bad-secret-err',
    'bad-timeout-err',
    'bad-timeout-nan-err',
    'bad-timeout-str-err',
    'bad-max-token-err',
    'bad-header-err',
    'bad-header-non-str-err',
    'bad-ip-header-err',
    'bad-verify-url-err',
    'bad-protocol-err',
]

const guardArbitrary: Arbitrary<GuardHistory> = weighted(
    [4, fc.record({ op: fc.constant('hmac' as const), scenario: fc.constantFrom(...HMAC_SCENARIOS) })],
    [5, fc.record({ op: fc.constant('turnstile' as const), scenario: fc.constantFrom(...TURNSTILE_SCENARIOS) })],
    [2, fc.record({ op: fc.constant('compose' as const), stopAtSecond: fc.boolean() })],
)

function expectedHmacOutcome(scenario: HmacScenario): unknown {
    const secret = '0123456789abcdef0123456789abcdef'
    switch (scenario) {
        case 'short-secret-err':
            return { threw: 'Error', message: 'hmacAnonymousScope requires a secret of at least 16 bytes' }
        case 'blank-cookie-err':
            return { threw: 'Error', message: 'hmacAnonymousScope cookie name must be non-empty' }
        case 'blank-ip-err':
            return { threw: 'Error', message: 'hmacAnonymousScope ipHeader name must be non-empty' }
        case 'bad-extract-err':
            return { threw: 'Error', message: 'hmacAnonymousScope extract must be a function' }
        case 'no-source-err':
            return {
                threw: 'Error',
                message: 'hmacAnonymousScope requires at least one of extract, cookie, or ipHeader',
            }
        case 'none-matched':
        case 'cookie-no-match':
        case 'whitespace-ip':
            return { returned: { digest: null, extractable: null } }
        case 'valid-extract':
        case 'valid-extract-no-ip': {
            const payload = JSON.stringify([
                'array',
                'feedback-anon-hmac-v1',
                'feedback',
                'extract',
                'feedback:ext-1',
                'ua-1',
            ])
            return {
                returned: { digest: createHmac('sha256', secret).update(payload).digest('hex'), extractable: false },
            }
        }
        case 'extract-empty-fallback-cookie': {
            const payload = JSON.stringify(['array', 'feedback-anon-hmac-v1', 'feedback', 'cookie', 'cookie-1', ''])
            return {
                returned: { digest: createHmac('sha256', secret).update(payload).digest('hex'), extractable: false },
            }
        }
        case 'valid-cookie-encoded': {
            const payload = JSON.stringify(['array', 'feedback-anon-hmac-v1', 'feedback', 'cookie', 'c val', ''])
            return {
                returned: { digest: createHmac('sha256', secret).update(payload).digest('hex'), extractable: false },
            }
        }
        case 'valid-cookie-malformed-percent': {
            const payload = JSON.stringify(['array', 'feedback-anon-hmac-v1', 'feedback', 'cookie', '%E0%A4%A'])
            return {
                returned: { digest: createHmac('sha256', secret).update(payload).digest('hex'), extractable: false },
            }
        }
        case 'valid-xff-ua': {
            const payload = JSON.stringify([
                'array',
                'feedback-anon-hmac-v1',
                'feedback',
                'ipHeader',
                '203.0.113.5',
                'ua-1',
            ])
            return {
                returned: { digest: createHmac('sha256', secret).update(payload).digest('hex'), extractable: false },
            }
        }
        case 'valid-custom-ip-uint8-secret': {
            const key = Uint8Array.from({ length: 16 }, (_, i) => i + 1)
            const payload = JSON.stringify(['array', 'feedback-anon-hmac-v1', 'feedback', 'ipHeader', '198.51.100.7'])
            return { returned: { digest: createHmac('sha256', key).update(payload).digest('hex'), extractable: false } }
        }
        default:
            throw new Error(`Unhandled hmac scenario: ${String(scenario)}`)
    }
}

function reachGuard(h: GuardHistory): string[] {
    if (h.op === 'hmac') {
        if (h.scenario.endsWith('-err')) return ['guard-config-error']
        if (h.scenario === 'none-matched' || h.scenario === 'cookie-no-match' || h.scenario === 'whitespace-ip') {
            return ['hmac-null']
        }
        return ['hmac-digest']
    }
    if (h.op === 'turnstile') {
        if (h.scenario.endsWith('-err') && !h.scenario.startsWith('body-')) return ['guard-config-error']
        if (
            [
                'skip-authenticated',
                'anon-with-skip-authenticated',
                'exact-max-token-ok',
                'min-max-token-ok',
                'success-with-remoteip',
                'success-no-remoteip',
            ].includes(h.scenario)
        ) {
            return ['turnstile-passed']
        }
        return ['turnstile-rejected']
    }
    return ['compose-checked']
}

oracleProperty({
    id: 'guards/hmac-turnstile-and-composition',
    owns: ['packages/better-feedback/src/guards.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every guard configuration and invocation, hmacAnonymousScope enforces >=16-byte secrets, extract > cookie > ipHeader precedence, X-Forwarded-For first-hop extraction, non-extractable keys, and HMAC-SHA256 digests; turnstileGuard skips only authenticated callers when skipAuthenticated is true, validates tokens/HTTP responses/timeouts fail-closed with timer cleanup, and composeGuards executes sequentially.',
        authority: 'packages/better-feedback/src/guards.ts and test/unit/policy-guards-presets.test.ts',
        limits: 'Uses injected fetch mocks and spies for Turnstile HTTP/timer and WebCrypto key extractability checks.',
    },
    histories: {
        arbitrary: guardArbitrary,
        states: [
            'guard-config-error',
            'hmac-null',
            'hmac-digest',
            'turnstile-passed',
            'turnstile-rejected',
            'compose-checked',
        ],
        runs: 120,
        fixedSeeds: SEEDS,
        constructed: [
            {
                name: 'hmac-config-error',
                enters: ['guard-config-error'],
                build: (): GuardHistory => ({ op: 'hmac', scenario: 'short-secret-err' }),
            },
            {
                name: 'hmac-none-matched-null',
                enters: ['hmac-null'],
                build: (): GuardHistory => ({ op: 'hmac', scenario: 'none-matched' }),
            },
            {
                name: 'hmac-cookie-no-match-null',
                enters: ['hmac-null'],
                build: (): GuardHistory => ({ op: 'hmac', scenario: 'cookie-no-match' }),
            },
            {
                name: 'hmac-whitespace-ip-null',
                enters: ['hmac-null'],
                build: (): GuardHistory => ({ op: 'hmac', scenario: 'whitespace-ip' }),
            },
            {
                name: 'hmac-xff-with-ua',
                enters: ['hmac-digest'],
                build: (): GuardHistory => ({ op: 'hmac', scenario: 'valid-xff-ua' }),
            },
            {
                name: 'hmac-extract-precedence',
                enters: ['hmac-digest'],
                build: (): GuardHistory => ({ op: 'hmac', scenario: 'valid-extract' }),
            },
            {
                name: 'hmac-extract-empty-fallback',
                enters: ['hmac-digest'],
                build: (): GuardHistory => ({ op: 'hmac', scenario: 'extract-empty-fallback-cookie' }),
            },
            {
                name: 'hmac-cookie-malformed-percent',
                enters: ['hmac-digest'],
                build: (): GuardHistory => ({ op: 'hmac', scenario: 'valid-cookie-malformed-percent' }),
            },
            {
                name: 'hmac-cookie-encoded-with-mismatch-first',
                enters: ['hmac-digest'],
                build: (): GuardHistory => ({ op: 'hmac', scenario: 'valid-cookie-encoded' }),
            },
            {
                name: 'turnstile-bad-header-error',
                enters: ['guard-config-error'],
                build: (): GuardHistory => ({ op: 'turnstile', scenario: 'bad-header-err' }),
            },
            {
                name: 'turnstile-success-remoteip',
                enters: ['turnstile-passed'],
                build: (): GuardHistory => ({ op: 'turnstile', scenario: 'success-with-remoteip' }),
            },
            {
                name: 'turnstile-success-no-remoteip',
                enters: ['turnstile-passed'],
                build: (): GuardHistory => ({ op: 'turnstile', scenario: 'success-no-remoteip' }),
            },
            {
                name: 'turnstile-exact-max-token-ok',
                enters: ['turnstile-passed'],
                build: (): GuardHistory => ({ op: 'turnstile', scenario: 'exact-max-token-ok' }),
            },
            {
                name: 'turnstile-min-max-token-ok',
                enters: ['turnstile-passed'],
                build: (): GuardHistory => ({ op: 'turnstile', scenario: 'min-max-token-ok' }),
            },
            {
                name: 'turnstile-http-502-with-success-json',
                enters: ['turnstile-rejected'],
                build: (): GuardHistory => ({ op: 'turnstile', scenario: 'http-502-with-success-json' }),
            },
            {
                name: 'turnstile-timeout-rejected',
                enters: ['turnstile-rejected'],
                build: (): GuardHistory => ({ op: 'turnstile', scenario: 'timeout-abort' }),
            },
            {
                name: 'compose-short-circuits',
                enters: ['compose-checked'],
                build: (): GuardHistory => ({ op: 'compose', stopAtSecond: true }),
            },
        ],
    },
    reached: reachGuard,
    model: (h): readonly Entry[] => {
        if (h.op === 'hmac') return [['hmac', expectedHmacOutcome(h.scenario)]]
        if (h.op === 'compose') {
            return [
                [
                    'compose',
                    h.stopAtSecond
                        ? {
                              outcome: { threw: 'APIError', statusCode: 429, code: 'STOP', message: 'stop' },
                              calls: ['first'],
                          }
                        : { outcome: { returned: undefined }, calls: ['first', 'third'] },
                ],
            ]
        }
        switch (h.scenario) {
            case 'bad-secret-err':
                return [['turnstile', { threw: 'Error', message: 'turnstileGuard requires a non-empty secret' }]]
            case 'bad-timeout-err':
            case 'bad-timeout-nan-err':
            case 'bad-timeout-str-err':
                return [
                    [
                        'turnstile',
                        { threw: 'Error', message: 'turnstileGuard timeoutMs must be a positive finite number' },
                    ],
                ]
            case 'bad-max-token-err':
                return [
                    [
                        'turnstile',
                        { threw: 'Error', message: 'turnstileGuard maxTokenLength must be a positive integer' },
                    ],
                ]
            case 'bad-header-err':
            case 'bad-header-non-str-err':
                return [['turnstile', { threw: 'Error', message: 'turnstileGuard header must be non-empty' }]]
            case 'bad-ip-header-err':
                return [['turnstile', { threw: 'Error', message: 'turnstileGuard ipHeader must be non-empty' }]]
            case 'bad-verify-url-err':
                return [['turnstile', { threw: 'Error', message: 'turnstileGuard verifyUrl must be non-empty' }]]
            case 'bad-protocol-err':
                return [['turnstile', { threw: 'Error', message: 'turnstileGuard verifyUrl must use http or https' }]]
            case 'skip-authenticated':
                return [
                    [
                        'turnstile',
                        {
                            returned: {
                                fetchCalls: 0,
                                method: null,
                                secret: null,
                                responseToken: null,
                                hasRemoteIp: false,
                                remoteIp: null,
                                clearedTimer: false,
                            },
                        },
                    ],
                ]
            case 'success-with-remoteip':
            case 'anon-with-skip-authenticated':
                return [
                    [
                        'turnstile',
                        {
                            returned: {
                                fetchCalls: 1,
                                method: 'POST',
                                secret: 'ts-secret',
                                responseToken: 'valid-tok',
                                hasRemoteIp: true,
                                remoteIp: '203.0.113.5',
                                clearedTimer: true,
                            },
                        },
                    ],
                ]
            case 'success-no-remoteip':
                return [
                    [
                        'turnstile',
                        {
                            returned: {
                                fetchCalls: 1,
                                method: 'POST',
                                secret: 'ts-secret',
                                responseToken: 'valid-tok',
                                hasRemoteIp: false,
                                remoteIp: null,
                                clearedTimer: true,
                            },
                        },
                    ],
                ]
            case 'min-max-token-ok':
                return [
                    [
                        'turnstile',
                        {
                            returned: {
                                fetchCalls: 1,
                                method: 'POST',
                                secret: 'ts-secret',
                                responseToken: 't',
                                hasRemoteIp: true,
                                remoteIp: '203.0.113.5',
                                clearedTimer: true,
                            },
                        },
                    ],
                ]
            case 'exact-max-token-ok':
                return [
                    [
                        'turnstile',
                        {
                            returned: {
                                fetchCalls: 1,
                                method: 'POST',
                                secret: 'ts-secret',
                                responseToken: 'x'.repeat(16),
                                hasRemoteIp: true,
                                remoteIp: '203.0.113.5',
                                clearedTimer: true,
                            },
                        },
                    ],
                ]
            case 'missing-token':
            case 'auth-without-skip-authenticated':
                return [
                    [
                        'turnstile',
                        {
                            threw: 'APIError',
                            statusCode: 403,
                            code: 'FEEDBACK_TURNSTILE',
                            message: 'Human verification token is required',
                        },
                    ],
                ]
            case 'fetch-throws-api-error':
                return [['turnstile', { threw: 'APIError', statusCode: 429, code: 'CUSTOM_TS', message: 'rate' }]]
            default:
                return [
                    [
                        'turnstile',
                        {
                            threw: 'APIError',
                            statusCode: 403,
                            code: 'FEEDBACK_TURNSTILE',
                            message: 'Human verification failed',
                        },
                    ],
                ]
        }
    },
    driver: async (h, observe) => {
        const mods = await loadModules(observe)
        if (!mods) return
        const { composeGuards, hmacAnonymousScope, turnstileGuard } = mods.guards
        if (h.op === 'hmac') {
            const importKeySpy = vi.spyOn(globalThis.crypto.subtle, 'importKey')
            try {
                observe(
                    'hmac',
                    await settled(async () => {
                        const secret = '0123456789abcdef0123456789abcdef'
                        const resolver =
                            h.scenario === 'short-secret-err'
                                ? hmacAnonymousScope({ secret: 'short', ipHeader: 'x-ip' })
                                : h.scenario === 'blank-cookie-err'
                                  ? hmacAnonymousScope({ secret, cookie: '   ' })
                                  : h.scenario === 'blank-ip-err'
                                    ? hmacAnonymousScope({ secret, ipHeader: '   ' })
                                    : h.scenario === 'bad-extract-err'
                                      ? hmacAnonymousScope({ secret, extract: 'bad' as unknown as () => string })
                                      : h.scenario === 'no-source-err'
                                        ? hmacAnonymousScope({ secret })
                                        : h.scenario === 'valid-custom-ip-uint8-secret'
                                          ? hmacAnonymousScope({
                                                secret: Uint8Array.from({ length: 16 }, (_, i) => i + 1),
                                                ipHeader: 'cf-connecting-ip',
                                            })
                                          : h.scenario === 'valid-cookie-malformed-percent'
                                            ? hmacAnonymousScope({ secret, cookie: 'vid' })
                                            : h.scenario === 'cookie-no-match'
                                              ? hmacAnonymousScope({ secret, cookie: 'vid' })
                                              : h.scenario === 'valid-extract-no-ip'
                                                ? hmacAnonymousScope({
                                                      secret,
                                                      extract: extractHmacModelExt,
                                                      cookie: 'vid',
                                                      includeUserAgent: true,
                                                  })
                                                : h.scenario === 'valid-cookie-encoded'
                                                  ? hmacAnonymousScope({
                                                        secret,
                                                        cookie: 'vid',
                                                        includeUserAgent: true,
                                                    })
                                                  : hmacAnonymousScope({
                                                        secret,
                                                        extract: extractHmacModelExt,
                                                        cookie: 'vid',
                                                        ipHeader: 'x-forwarded-for',
                                                        includeUserAgent: true,
                                                    })
                        const headers = new Headers(
                            h.scenario === 'valid-extract'
                                ? {
                                      'x-ext': 'ext-1',
                                      cookie: 'vid=cookie-1',
                                      'x-forwarded-for': '9.9.9.9',
                                      'user-agent': 'ua-1',
                                  }
                                : h.scenario === 'valid-extract-no-ip'
                                  ? { 'x-ext': 'ext-1', cookie: 'vid=cookie-1', 'user-agent': 'ua-1' }
                                  : h.scenario === 'extract-empty-fallback-cookie'
                                    ? { 'x-ext': '', cookie: 'vid=cookie-1' }
                                    : h.scenario === 'valid-cookie-encoded'
                                      ? { cookie: 'other=wrong; vid=c%20val' }
                                      : h.scenario === 'valid-cookie-malformed-percent'
                                        ? { cookie: 'vidX; noval; vid=%E0%A4%A' }
                                        : h.scenario === 'cookie-no-match'
                                          ? { cookie: 'other=1' }
                                          : h.scenario === 'valid-xff-ua'
                                            ? { 'x-forwarded-for': '203.0.113.5, 10.0.0.1', 'user-agent': 'ua-1' }
                                            : h.scenario === 'whitespace-ip'
                                              ? { 'x-forwarded-for': ' , 10.0.0.1' }
                                              : h.scenario === 'valid-custom-ip-uint8-secret'
                                                ? { 'cf-connecting-ip': ' 198.51.100.7 ' }
                                                : { cookie: 'vid=' },
                        )
                        const digest = await resolver({ model: 'feedback', headers })
                        const extractable = importKeySpy.mock.calls.length > 0 ? importKeySpy.mock.calls[0]![3] : null
                        return { digest, extractable }
                    }),
                )
            } finally {
                importKeySpy.mockRestore()
            }
            return
        }
        if (h.op === 'compose') {
            const calls: string[] = []
            const composed = composeGuards(
                undefined,
                () => {
                    calls.push('first')
                },
                () => {
                    if (h.stopAtSecond) throw new APIError('TOO_MANY_REQUESTS', { code: 'STOP', message: 'stop' })
                },
                () => {
                    calls.push('third')
                },
            )
            const res = await settled(() => composed(makeCtx()))
            observe('compose', { outcome: res, calls })
            return
        }
        const clearSpy = vi.spyOn(globalThis, 'clearTimeout')
        let clearedAfterWait = false
        try {
            const res = await settled(async () => {
                let fetchCalls = 0
                let method: string | null = null
                let secret: string | null = null
                let responseToken: string | null = null
                let hasRemoteIp = false
                let remoteIp: string | null = null
                const mockFetch: typeof fetch = (_input, init) => {
                    fetchCalls++
                    method = init?.method ?? null
                    const body = init?.body
                    if (body instanceof URLSearchParams) {
                        secret = body.get('secret')
                        responseToken = body.get('response')
                        hasRemoteIp = body.has('remoteip')
                        remoteIp = body.get('remoteip')
                    }
                    if (h.scenario === 'http-502') return Promise.resolve(new Response('bad', { status: 502 }))
                    if (h.scenario === 'http-502-with-success-json') {
                        return Promise.resolve(Response.json({ success: true }, { status: 502 }))
                    }
                    if (h.scenario === 'success-false') return Promise.resolve(Response.json({ success: false }))
                    if (h.scenario === 'body-non-object') return Promise.resolve(Response.json(null))
                    if (h.scenario === 'body-prim-err') return Promise.resolve(Response.json('bad'))
                    if (h.scenario === 'body-missing-success') return Promise.resolve(Response.json({}))
                    if (h.scenario === 'fetch-throws-raw') return Promise.reject(new Error('network'))
                    if (h.scenario === 'fetch-throws-api-error') {
                        return Promise.reject(new APIError('TOO_MANY_REQUESTS', { code: 'CUSTOM_TS', message: 'rate' }))
                    }
                    if (h.scenario === 'timeout-abort') {
                        return new Promise((_resolve, reject) => {
                            init?.signal?.addEventListener('abort', () =>
                                reject(new DOMException('Aborted', 'AbortError')),
                            )
                        })
                    }
                    return Promise.resolve(Response.json({ success: true }))
                }
                const guard = turnstileGuard(
                    h.scenario === 'bad-secret-err'
                        ? { secret: '  ' }
                        : h.scenario === 'bad-timeout-err'
                          ? { secret: 's', timeoutMs: 0 }
                          : h.scenario === 'bad-timeout-nan-err'
                            ? { secret: 's', timeoutMs: Number.NaN }
                            : h.scenario === 'bad-timeout-str-err'
                              ? { secret: 's', timeoutMs: '5' as unknown as number }
                              : h.scenario === 'bad-max-token-err'
                                ? { secret: 's', maxTokenLength: 1.5 }
                                : h.scenario === 'bad-header-err'
                                  ? { secret: 's', header: ' ' }
                                  : h.scenario === 'bad-header-non-str-err'
                                    ? { secret: 's', header: 123 as unknown as string }
                                    : h.scenario === 'bad-ip-header-err'
                                      ? { secret: 's', ipHeader: ' ' }
                                      : h.scenario === 'bad-verify-url-err'
                                        ? { secret: 's', verifyUrl: ' ' }
                                        : h.scenario === 'bad-protocol-err'
                                          ? { secret: 's', verifyUrl: 'ftp://bad.test' }
                                          : {
                                                secret: 'ts-secret',
                                                ...(h.scenario === 'success-no-remoteip'
                                                    ? {}
                                                    : { ipHeader: 'x-forwarded-for' }),
                                                skipAuthenticated:
                                                    h.scenario === 'skip-authenticated' ||
                                                    h.scenario === 'anon-with-skip-authenticated',
                                                timeoutMs: h.scenario === 'timeout-abort' ? 2 : 500,
                                                maxTokenLength: h.scenario === 'min-max-token-ok' ? 1 : 16,
                                                fetch: mockFetch,
                                            },
                )
                const headers = new Headers(
                    h.scenario === 'missing-token' || h.scenario === 'auth-without-skip-authenticated'
                        ? {}
                        : h.scenario === 'min-max-token-ok'
                          ? { 'x-turnstile-token': 't', 'x-forwarded-for': '203.0.113.5' }
                          : h.scenario === 'exact-max-token-ok'
                            ? { 'x-turnstile-token': 'x'.repeat(16), 'x-forwarded-for': '203.0.113.5' }
                            : h.scenario === 'oversized-token'
                              ? { 'x-turnstile-token': 'x'.repeat(17) }
                              : h.scenario === 'success-no-remoteip'
                                ? { 'x-turnstile-token': 'valid-tok' }
                                : { 'x-turnstile-token': 'valid-tok', 'x-forwarded-for': '203.0.113.5, 10.0.0.1' },
                )
                await guard(
                    makeCtx({
                        session:
                            h.scenario === 'skip-authenticated' || h.scenario === 'auth-without-skip-authenticated'
                                ? makeSess('u1')
                                : null,
                        headers,
                    }),
                )
                clearedAfterWait = clearSpy.mock.calls.length > 0
                return {
                    fetchCalls,
                    method,
                    secret,
                    responseToken,
                    hasRemoteIp,
                    remoteIp,
                    clearedTimer: clearedAfterWait,
                }
            })
            observe('turnstile', res)
        } finally {
            clearSpy.mockRestore()
        }
    },
    check: traceCheck('guards/hmac-turnstile-and-composition'),
    calibrations: [
        {
            name: 'HMAC digest must not pass without matching source',
            law: 'guards/hmac-turnstile-and-composition',
            history: { constructed: 'hmac-none-matched-null' },
            corrupt: (trace) =>
                replaceAt(trace, 'hmac', () => ({ returned: { digest: 'deadbeef', extractable: false } })),
        },
        {
            name: 'Turnstile timeout must reject with 403 FEEDBACK_TURNSTILE',
            law: 'guards/hmac-turnstile-and-composition',
            history: { constructed: 'turnstile-timeout-rejected' },
            corrupt: (trace) =>
                replaceAt(trace, 'turnstile', () => ({
                    returned: {
                        fetchCalls: 1,
                        method: 'POST',
                        secret: 'ts-secret',
                        responseToken: 'valid-tok',
                        hasRemoteIp: true,
                        remoteIp: null,
                        clearedTimer: true,
                    },
                })),
        },
    ],
})

type PrimitivePresetCase =
    | 'states-ok'
    | 'states-empty-err'
    | 'states-blank-err'
    | 'states-dup-err'
    | 'states-reserved-err'
    | 'ref-default'
    | 'ref-cascade'
    | 'ref-invalid-err'

type ModelPresetKind =
    | 'public-keyed'
    | 'public-unkeyed'
    | 'public-both-err'
    | 'public-neither-err'
    | 'public-unkeyed-replay-err'
    | 'public-bad-anon-fn-err'
    | 'public-bad-replay-fn-err'
    | 'inquiry-staff-editable'
    | 'inquiry-staff-no-editable'
    | 'inquiry-owner-editable-no-staff'
    | 'inquiry-no-staff-no-editable'
    | 'inquiry-bad-editable-err'
    | 'ticket-full'
    | 'ticket-no-transitions-noop'
    | 'ticket-noop-allowed'
    | 'ticket-bad-source-err'
    | 'ticket-bad-target-err'

type PresetHistory =
    | { readonly op: 'primitive'; readonly pcase: PrimitivePresetCase }
    | { readonly op: 'preset'; readonly kind: ModelPresetKind }

const PRIMITIVE_PRESET_CASES: readonly PrimitivePresetCase[] = [
    'states-ok',
    'states-empty-err',
    'states-blank-err',
    'states-dup-err',
    'states-reserved-err',
    'ref-default',
    'ref-cascade',
    'ref-invalid-err',
]

const MODEL_PRESET_KINDS: readonly ModelPresetKind[] = [
    'public-keyed',
    'public-unkeyed',
    'public-both-err',
    'public-neither-err',
    'public-unkeyed-replay-err',
    'public-bad-anon-fn-err',
    'public-bad-replay-fn-err',
    'inquiry-staff-editable',
    'inquiry-staff-no-editable',
    'inquiry-owner-editable-no-staff',
    'inquiry-no-staff-no-editable',
    'inquiry-bad-editable-err',
    'ticket-full',
    'ticket-no-transitions-noop',
    'ticket-noop-allowed',
    'ticket-bad-source-err',
    'ticket-bad-target-err',
]

const presetArbitrary: Arbitrary<PresetHistory> = weighted(
    [3, fc.record({ op: fc.constant('primitive' as const), pcase: fc.constantFrom(...PRIMITIVE_PRESET_CASES) })],
    [5, fc.record({ op: fc.constant('preset' as const), kind: fc.constantFrom(...MODEL_PRESET_KINDS) })],
)

function reachPreset(h: PresetHistory): string[] {
    if (h.op === 'primitive') {
        return [h.pcase.endsWith('-err') ? 'preset-config-error' : 'primitive-ok']
    }
    return [h.kind.endsWith('-err') ? 'preset-config-error' : 'preset-model-ok']
}

oracleProperty({
    id: 'presets/states-references-and-models',
    owns: ['packages/better-feedback/src/presets.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every preset configuration, defineStates and userReference enforce safe keys/actions and default markings, and publicForm/userInquiry/ticketWorkflow reject invalid combinations while configuring exact schemas, merged list allowlists, and owner/staff/admin/transition access matrices.',
        authority: 'packages/better-feedback/src/presets.ts and test/unit/policy-guards-presets.test.ts',
        limits: 'Evaluates preset access callbacks against representative owner, staff, admin, and anonymous contexts.',
    },
    histories: {
        arbitrary: presetArbitrary,
        states: ['primitive-ok', 'preset-model-ok', 'preset-config-error'],
        runs: 100,
        fixedSeeds: SEEDS,
        constructed: [
            {
                name: 'define-states-and-user-ref',
                enters: ['primitive-ok'],
                build: (): PresetHistory => ({ op: 'primitive', pcase: 'states-ok' }),
            },
            {
                name: 'public-form-keyed',
                enters: ['preset-model-ok'],
                build: (): PresetHistory => ({ op: 'preset', kind: 'public-keyed' }),
            },
            {
                name: 'inquiry-staff-editable',
                enters: ['preset-model-ok'],
                build: (): PresetHistory => ({ op: 'preset', kind: 'inquiry-staff-editable' }),
            },
            {
                name: 'inquiry-staff-no-editable',
                enters: ['preset-model-ok'],
                build: (): PresetHistory => ({ op: 'preset', kind: 'inquiry-staff-no-editable' }),
            },
            {
                name: 'inquiry-owner-editable-no-staff',
                enters: ['preset-model-ok'],
                build: (): PresetHistory => ({ op: 'preset', kind: 'inquiry-owner-editable-no-staff' }),
            },
            {
                name: 'inquiry-no-staff-no-editable',
                enters: ['preset-model-ok'],
                build: (): PresetHistory => ({ op: 'preset', kind: 'inquiry-no-staff-no-editable' }),
            },
            {
                name: 'ticket-workflow-full',
                enters: ['preset-model-ok'],
                build: (): PresetHistory => ({ op: 'preset', kind: 'ticket-full' }),
            },
            {
                name: 'ticket-workflow-no-transitions',
                enters: ['preset-model-ok'],
                build: (): PresetHistory => ({ op: 'preset', kind: 'ticket-no-transitions-noop' }),
            },
            {
                name: 'ticket-workflow-noop-allowed',
                enters: ['preset-model-ok'],
                build: (): PresetHistory => ({ op: 'preset', kind: 'ticket-noop-allowed' }),
            },
            {
                name: 'public-form-neither-err',
                enters: ['preset-config-error'],
                build: (): PresetHistory => ({ op: 'preset', kind: 'public-neither-err' }),
            },
        ],
    },
    reached: reachPreset,
    model: (h): readonly Entry[] => {
        if (h.op === 'primitive') {
            switch (h.pcase) {
                case 'states-ok':
                    return [
                        [
                            'primitive',
                            {
                                returned: {
                                    value: { open: { default: true }, closed: {} },
                                    descriptors: {
                                        open: { enumerable: true, configurable: true, writable: true },
                                        closed: { enumerable: true, configurable: true, writable: true },
                                    },
                                },
                            },
                        ],
                    ]
                case 'states-empty-err':
                    return [['primitive', { threw: 'Error', message: 'defineStates requires at least one state key' }]]
                case 'states-blank-err':
                    return [
                        ['primitive', { threw: 'Error', message: 'defineStates requires non-empty string state keys' }],
                    ]
                case 'states-dup-err':
                    return [['primitive', { threw: 'Error', message: 'Duplicate state key in defineStates: open' }]]
                case 'states-reserved-err':
                    return [['primitive', { threw: 'Error', message: 'Unsafe feedback state: __proto__' }]]
                case 'ref-default':
                    return [
                        [
                            'primitive',
                            {
                                returned: {
                                    fields: {
                                        userId: { references: { model: 'user', field: 'id', onDelete: 'set null' } },
                                    },
                                },
                            },
                        ],
                    ]
                case 'ref-cascade':
                    return [
                        [
                            'primitive',
                            {
                                returned: {
                                    fields: {
                                        userId: { references: { model: 'user', field: 'id', onDelete: 'cascade' } },
                                    },
                                },
                            },
                        ],
                    ]
                case 'ref-invalid-err':
                    return [
                        ['primitive', { threw: 'Error', message: 'Unsupported userReference onDelete action: bad' }],
                    ]
                default:
                    throw new Error(`Unhandled primitive preset case: ${String(h.pcase)}`)
            }
        }
        switch (h.kind) {
            case 'public-both-err':
                return [
                    [
                        'preset',
                        { threw: 'Error', message: 'publicForm cannot combine idempotency: false with anonymousScope' },
                    ],
                ]
            case 'public-neither-err':
                return [
                    [
                        'preset',
                        { threw: 'Error', message: 'publicForm requires either anonymousScope or idempotency: false' },
                    ],
                ]
            case 'public-unkeyed-replay-err':
                return [
                    ['preset', { threw: 'Error', message: 'publicForm cannot combine idempotency: false with replay' }],
                ]
            case 'public-bad-anon-fn-err':
                return [['preset', { threw: 'Error', message: 'publicForm anonymousScope must be a function' }]]
            case 'public-bad-replay-fn-err':
                return [['preset', { threw: 'Error', message: 'publicForm replay must be a function' }]]
            case 'inquiry-bad-editable-err':
                return [
                    ['preset', { threw: 'Error', message: 'userInquiry editableInStates state is not defined: nope' }],
                ]
            case 'ticket-bad-source-err':
                return [
                    [
                        'preset',
                        { threw: 'Error', message: 'ticketWorkflow transition source state is not defined: bad' },
                    ],
                ]
            case 'ticket-bad-target-err':
                return [
                    [
                        'preset',
                        { threw: 'Error', message: 'ticketWorkflow transition target state is not defined: bad' },
                    ],
                ]
            case 'public-keyed':
                return [
                    [
                        'preset',
                        {
                            returned: {
                                fieldsKeys: ['msg'],
                                stateKeys: ['received'],
                                modelName: 'pub',
                                userIdFieldName: null,
                                userIdOnDelete: null,
                                stateFieldName: null,
                                list: { filters: ['state'] },
                                idempotency: { anon: 'anon', replay: true },
                                hasValidate: true,
                                hasAfterHook: true,
                                rateLimit: 'rl',
                                createAnon: true,
                                createAuth: true,
                                readOwner: false,
                                readStaff: false,
                                listOwner: false,
                                listStaff: false,
                                updateOwnerOpen: true,
                                updateOwnerClosed: true,
                                updateStaff: true,
                                transitionOwner: false,
                                transitionStaffValid: false,
                                transitionStaffNoop: false,
                                transitionStaffInvalid: false,
                                deleteOwner: false,
                                deleteStaff: false,
                                deleteAdmin: false,
                            },
                        },
                    ],
                ]
            case 'public-unkeyed':
                return [
                    [
                        'preset',
                        {
                            returned: {
                                fieldsKeys: ['msg'],
                                stateKeys: ['received'],
                                modelName: null,
                                userIdFieldName: null,
                                userIdOnDelete: null,
                                stateFieldName: null,
                                list: null,
                                idempotency: 'false',
                                hasValidate: false,
                                hasAfterHook: false,
                                rateLimit: null,
                                createAnon: true,
                                createAuth: true,
                                readOwner: false,
                                readStaff: false,
                                listOwner: false,
                                listStaff: false,
                                updateOwnerOpen: false,
                                updateOwnerClosed: false,
                                updateStaff: false,
                                transitionOwner: false,
                                transitionStaffValid: false,
                                transitionStaffNoop: false,
                                transitionStaffInvalid: false,
                                deleteOwner: false,
                                deleteStaff: false,
                                deleteAdmin: false,
                            },
                        },
                    ],
                ]
            case 'inquiry-staff-editable':
                return [
                    [
                        'preset',
                        {
                            returned: {
                                fieldsKeys: ['subject'],
                                stateKeys: ['open', 'answered', 'closed'],
                                modelName: 'inq',
                                userIdFieldName: 'author_id',
                                userIdOnDelete: 'cascade',
                                stateFieldName: null,
                                list: {
                                    filters: ['state'],
                                    orderBy: ['createdAt', 'updatedAt'],
                                    count: true,
                                    search: ['subject'],
                                },
                                idempotency: 'false',
                                hasValidate: true,
                                hasAfterHook: true,
                                rateLimit: 'rl-inq',
                                createAnon: false,
                                createAuth: true,
                                readOwner: true,
                                readStaff: true,
                                listOwner: { where: [{ field: 'topOwner', value: 'user_1' }] },
                                listStaff: { where: [] },
                                updateOwnerOpen: true,
                                updateOwnerClosed: false,
                                updateStaff: true,
                                transitionOwner: false,
                                transitionStaffValid: true,
                                transitionStaffNoop: true,
                                transitionStaffInvalid: true,
                                deleteOwner: false,
                                deleteStaff: false,
                                deleteAdmin: false,
                            },
                        },
                    ],
                ]
            case 'inquiry-staff-no-editable':
                return [
                    [
                        'preset',
                        {
                            returned: {
                                fieldsKeys: ['subject'],
                                stateKeys: ['open', 'answered', 'closed'],
                                modelName: 'only_name',
                                userIdFieldName: null,
                                userIdOnDelete: 'set null',
                                stateFieldName: null,
                                list: { filters: ['state'], orderBy: ['createdAt', 'updatedAt'], count: true },
                                idempotency: 'unset',
                                hasValidate: false,
                                hasAfterHook: false,
                                rateLimit: null,
                                createAnon: false,
                                createAuth: true,
                                readOwner: true,
                                readStaff: true,
                                listOwner: { where: [{ field: 'roleOwner', value: 'user_1' }] },
                                listStaff: { where: [] },
                                updateOwnerOpen: false,
                                updateOwnerClosed: false,
                                updateStaff: true,
                                transitionOwner: false,
                                transitionStaffValid: true,
                                transitionStaffNoop: true,
                                transitionStaffInvalid: true,
                                deleteOwner: false,
                                deleteStaff: false,
                                deleteAdmin: false,
                            },
                        },
                    ],
                ]
            case 'inquiry-owner-editable-no-staff':
                return [
                    [
                        'preset',
                        {
                            returned: {
                                fieldsKeys: ['subject'],
                                stateKeys: ['open', 'answered', 'closed'],
                                modelName: null,
                                userIdFieldName: null,
                                userIdOnDelete: 'set null',
                                stateFieldName: null,
                                list: { filters: ['state'], orderBy: ['createdAt', 'updatedAt'], count: true },
                                idempotency: 'unset',
                                hasValidate: false,
                                hasAfterHook: false,
                                rateLimit: null,
                                createAnon: false,
                                createAuth: true,
                                readOwner: true,
                                readStaff: false,
                                listOwner: { where: [{ field: 'userId', value: 'user_1' }] },
                                listStaff: { where: [{ field: 'userId', value: 'staff_1' }] },
                                updateOwnerOpen: true,
                                updateOwnerClosed: false,
                                updateStaff: false,
                                transitionOwner: false,
                                transitionStaffValid: false,
                                transitionStaffNoop: false,
                                transitionStaffInvalid: false,
                                deleteOwner: false,
                                deleteStaff: false,
                                deleteAdmin: false,
                            },
                        },
                    ],
                ]
            case 'inquiry-no-staff-no-editable':
                return [
                    [
                        'preset',
                        {
                            returned: {
                                fieldsKeys: ['subject'],
                                stateKeys: ['open', 'answered', 'closed'],
                                modelName: null,
                                userIdFieldName: null,
                                userIdOnDelete: 'set null',
                                stateFieldName: null,
                                list: { filters: ['state'], orderBy: ['createdAt', 'updatedAt'], count: true },
                                idempotency: 'unset',
                                hasValidate: false,
                                hasAfterHook: false,
                                rateLimit: null,
                                createAnon: false,
                                createAuth: true,
                                readOwner: true,
                                readStaff: false,
                                listOwner: { where: [{ field: 'userId', value: 'user_1' }] },
                                listStaff: { where: [{ field: 'userId', value: 'staff_1' }] },
                                updateOwnerOpen: false,
                                updateOwnerClosed: false,
                                updateStaff: false,
                                transitionOwner: false,
                                transitionStaffValid: false,
                                transitionStaffNoop: false,
                                transitionStaffInvalid: false,
                                deleteOwner: false,
                                deleteStaff: false,
                                deleteAdmin: false,
                            },
                        },
                    ],
                ]
            case 'ticket-full':
                return [
                    [
                        'preset',
                        {
                            returned: {
                                fieldsKeys: ['title'],
                                stateKeys: ['open', 'in_progress', 'resolved', 'closed'],
                                modelName: 'tkt',
                                userIdFieldName: null,
                                userIdOnDelete: 'restrict',
                                stateFieldName: 'ticket_state',
                                list: {
                                    filters: ['state', 'userId'],
                                    orderBy: ['createdAt', 'updatedAt'],
                                    count: true,
                                },
                                idempotency: 'false',
                                hasValidate: true,
                                hasAfterHook: true,
                                rateLimit: 'rl-tkt',
                                createAnon: false,
                                createAuth: true,
                                readOwner: true,
                                readStaff: true,
                                listOwner: { where: [{ field: 'topOwner', value: 'user_1' }] },
                                listStaff: { where: [] },
                                updateOwnerOpen: false,
                                updateOwnerClosed: false,
                                updateStaff: true,
                                transitionOwner: false,
                                transitionStaffValid: true,
                                transitionStaffNoop: false,
                                transitionStaffInvalid: false,
                                deleteOwner: false,
                                deleteStaff: false,
                                deleteAdmin: true,
                            },
                        },
                    ],
                ]
            case 'ticket-no-transitions-noop':
                return [
                    [
                        'preset',
                        {
                            returned: {
                                fieldsKeys: ['title'],
                                stateKeys: ['open', 'in_progress', 'resolved', 'closed'],
                                modelName: null,
                                userIdFieldName: null,
                                userIdOnDelete: 'set null',
                                stateFieldName: null,
                                list: {
                                    filters: ['state', 'userId'],
                                    orderBy: ['createdAt', 'updatedAt'],
                                    count: true,
                                },
                                idempotency: 'unset',
                                hasValidate: false,
                                hasAfterHook: false,
                                rateLimit: null,
                                createAnon: false,
                                createAuth: true,
                                readOwner: true,
                                readStaff: true,
                                listOwner: { where: [{ field: 'roleOwner', value: 'user_1' }] },
                                listStaff: { where: [] },
                                updateOwnerOpen: false,
                                updateOwnerClosed: false,
                                updateStaff: true,
                                transitionOwner: false,
                                transitionStaffValid: true,
                                transitionStaffNoop: true,
                                transitionStaffInvalid: true,
                                deleteOwner: false,
                                deleteStaff: false,
                                deleteAdmin: false,
                            },
                        },
                    ],
                ]
            case 'ticket-noop-allowed':
                return [
                    [
                        'preset',
                        {
                            returned: {
                                fieldsKeys: ['title'],
                                stateKeys: ['open', 'in_progress', 'resolved', 'closed'],
                                modelName: null,
                                userIdFieldName: null,
                                userIdOnDelete: 'set null',
                                stateFieldName: null,
                                list: {
                                    filters: ['state', 'userId'],
                                    orderBy: ['createdAt', 'updatedAt'],
                                    count: true,
                                },
                                idempotency: 'unset',
                                hasValidate: false,
                                hasAfterHook: false,
                                rateLimit: null,
                                createAnon: false,
                                createAuth: true,
                                readOwner: true,
                                readStaff: true,
                                listOwner: { where: [{ field: 'userId', value: 'user_1' }] },
                                listStaff: { where: [] },
                                updateOwnerOpen: false,
                                updateOwnerClosed: false,
                                updateStaff: true,
                                transitionOwner: false,
                                transitionStaffValid: true,
                                transitionStaffNoop: true,
                                transitionStaffInvalid: false,
                                deleteOwner: false,
                                deleteStaff: false,
                                deleteAdmin: false,
                            },
                        },
                    ],
                ]
            default:
                throw new Error(`Unhandled preset kind: ${String(h.kind)}`)
        }
    },
    driver: async (h, observe) => {
        const mods = await loadModules(observe)
        if (!mods) return
        const { defineStates, publicForm, ticketWorkflow, userInquiry, userReference } = mods.presets
        if (h.op === 'primitive') {
            observe(
                'primitive',
                outcome(() => {
                    switch (h.pcase) {
                        case 'states-ok': {
                            const value = defineStates(['open', 'closed'])
                            const openDesc = Object.getOwnPropertyDescriptor(value, 'open')
                            const closedDesc = Object.getOwnPropertyDescriptor(value, 'closed')
                            return {
                                value,
                                descriptors: {
                                    open: openDesc
                                        ? {
                                              enumerable: openDesc.enumerable,
                                              configurable: openDesc.configurable,
                                              writable: openDesc.writable,
                                          }
                                        : null,
                                    closed: closedDesc
                                        ? {
                                              enumerable: closedDesc.enumerable,
                                              configurable: closedDesc.configurable,
                                              writable: closedDesc.writable,
                                          }
                                        : null,
                                },
                            }
                        }
                        case 'states-empty-err':
                            return defineStates([] as unknown as ['a'])
                        case 'states-blank-err':
                            return defineStates([''])
                        case 'states-dup-err':
                            return defineStates(['open', 'open'])
                        case 'states-reserved-err':
                            return defineStates(['__proto__'])
                        case 'ref-default':
                            return userReference()
                        case 'ref-cascade':
                            return userReference('cascade')
                        case 'ref-invalid-err':
                            return userReference('bad' as 'set null')
                        default:
                            throw new Error(`Unhandled primitive preset case: ${String(h.pcase)}`)
                    }
                }),
            )
            return
        }
        observe(
            'preset',
            await settled(async () => {
                const ownerRec = makeRec({ topOwner: 'user_1', roleOwner: 'user_1' })
                const ownerCtx = makeCtx({ record: ownerRec })
                const closedCtx = makeCtx({
                    record: makeRec({ state: 'closed', topOwner: 'user_1', roleOwner: 'user_1' }),
                })
                const anonCtx = makeCtx({ session: null })
                const staffCtx = makeCtx({ session: makeSess('staff_1', { role: 'support' }), record: ownerRec })
                const adminCtx = makeCtx({ session: makeSess('admin_1', { role: 'admin' }), record: ownerRec })

                const inspectModel = async (m: FeedbackModel) => {
                    const userIdRef = m.schema?.fields?.userId
                    const idem =
                        m.idempotency === false
                            ? 'false'
                            : m.idempotency
                              ? {
                                    anon: m.idempotency.anonymousScope
                                        ? await m.idempotency.anonymousScope({ model: 'x', headers: new Headers() })
                                        : null,
                                    replay: m.idempotency.replay ? await m.idempotency.replay(ownerCtx) : null,
                                }
                              : 'unset'
                    return {
                        fieldsKeys: Object.keys(m.fields),
                        stateKeys: Object.keys(m.states),
                        modelName: m.schema?.modelName ?? null,
                        userIdFieldName: userIdRef?.fieldName ?? null,
                        userIdOnDelete: userIdRef?.references?.onDelete ?? null,
                        stateFieldName: m.schema?.fields?.state?.fieldName ?? null,
                        list: m.list ?? null,
                        idempotency: idem,
                        hasValidate: m.validate !== undefined,
                        hasAfterHook: typeof m.hooks?.create?.after === 'function',
                        rateLimit: m.rateLimitScope
                            ? await m.rateLimitScope({ model: 'x', headers: new Headers() })
                            : null,
                        createAnon: await m.access!.create!(anonCtx),
                        createAuth: await m.access!.create!(ownerCtx),
                        readOwner: await m.access!.read!(ownerCtx),
                        readStaff: await m.access!.read!(staffCtx),
                        listOwner: await m.access!.list!(ownerCtx),
                        listStaff: await m.access!.list!(staffCtx),
                        updateOwnerOpen: await m.access!.update!(ownerCtx),
                        updateOwnerClosed: await m.access!.update!(closedCtx),
                        updateStaff: await m.access!.update!(staffCtx),
                        transitionOwner: await m.access!.transition!(
                            makeCtx({
                                session: ownerCtx.session,
                                operation: 'transition',
                                record: ownerRec,
                                targetState: 'in_progress',
                            }),
                        ),
                        transitionStaffValid: await m.access!.transition!(
                            makeCtx({
                                session: staffCtx.session,
                                operation: 'transition',
                                record: ownerRec,
                                targetState: 'in_progress',
                            }),
                        ),
                        transitionStaffNoop: await m.access!.transition!(
                            makeCtx({
                                session: staffCtx.session,
                                operation: 'transition',
                                record: ownerRec,
                                targetState: 'open',
                            }),
                        ),
                        transitionStaffInvalid: await m.access!.transition!(
                            makeCtx({
                                session: staffCtx.session,
                                operation: 'transition',
                                record: ownerRec,
                                targetState: 'closed',
                            }),
                        ),
                        deleteOwner: await m.access!.delete!(ownerCtx),
                        deleteStaff: await m.access!.delete!(staffCtx),
                        deleteAdmin: await m.access!.delete!(adminCtx),
                    }
                }

                if (h.kind.startsWith('public-')) {
                    const m = publicForm(
                        h.kind === 'public-keyed'
                            ? {
                                  fields: { msg: { type: 'string' } },
                                  anonymousScope: () => 'anon',
                                  replay: () => true,
                                  rateLimitScope: () => 'rl',
                                  schema: { modelName: 'pub' },
                                  list: { filters: ['state'] },
                                  validate: testStandardValidator,
                                  hooks: { create: { after: () => {} } },
                                  access: { update: () => true, delete: undefined },
                              }
                            : h.kind === 'public-unkeyed'
                              ? { fields: { msg: { type: 'string' } }, idempotency: false }
                              : h.kind === 'public-both-err'
                                ? ({
                                      fields: { msg: { type: 'string' } },
                                      idempotency: false,
                                      anonymousScope: () => 'a',
                                  } as never)
                                : h.kind === 'public-neither-err'
                                  ? ({ fields: { msg: { type: 'string' } } } as never)
                                  : h.kind === 'public-unkeyed-replay-err'
                                    ? ({
                                          fields: { msg: { type: 'string' } },
                                          idempotency: false,
                                          replay: () => true,
                                      } as never)
                                    : h.kind === 'public-bad-anon-fn-err'
                                      ? ({ fields: { msg: { type: 'string' } }, anonymousScope: 'bad' } as never)
                                      : ({
                                            fields: { msg: { type: 'string' } },
                                            anonymousScope: () => 'a',
                                            replay: 'bad',
                                        } as never),
                    )
                    return inspectModel(m)
                }
                if (h.kind.startsWith('inquiry-')) {
                    const m = userInquiry(
                        h.kind === 'inquiry-bad-editable-err'
                            ? {
                                  fields: { subject: { type: 'string' } },
                                  editableInStates: ['nope' as unknown as 'open'],
                              }
                            : h.kind === 'inquiry-staff-editable'
                              ? {
                                    fields: { subject: { type: 'string' } },
                                    ownerField: 'topOwner',
                                    staffRoles: ['support'],
                                    roleOptions: { ownerField: 'roleOwner' },
                                    editableInStates: ['open'],
                                    onUserDelete: 'cascade',
                                    schema: { modelName: 'inq', fields: { userId: { fieldName: 'author_id' } } },
                                    list: { search: ['subject'], orderBy: undefined },
                                    idempotency: false,
                                    validate: testStandardValidator,
                                    hooks: { create: { after: () => {} } },
                                    rateLimitScope: () => 'rl-inq',
                                    access: { delete: undefined },
                                }
                              : h.kind === 'inquiry-staff-no-editable'
                                ? {
                                      fields: { subject: { type: 'string' } },
                                      staffRoles: ['support'],
                                      roleOptions: { ownerField: 'roleOwner' },
                                      schema: { modelName: 'only_name' },
                                  }
                                : h.kind === 'inquiry-owner-editable-no-staff'
                                  ? {
                                        fields: { subject: { type: 'string' } },
                                        editableInStates: ['open'],
                                    }
                                  : {
                                        fields: { subject: { type: 'string' } },
                                        schema: { fields: {} },
                                    },
                    )
                    return inspectModel(m)
                }
                const t = ticketWorkflow(
                    h.kind === 'ticket-bad-source-err'
                        ? {
                              staffRoles: ['support'],
                              fields: { title: { type: 'string' } },
                              transitions: { ['bad' as 'open']: ['closed'] },
                          }
                        : h.kind === 'ticket-bad-target-err'
                          ? {
                                staffRoles: ['support'],
                                fields: { title: { type: 'string' } },
                                transitions: { open: ['bad' as 'closed'] },
                            }
                          : h.kind === 'ticket-no-transitions-noop'
                            ? {
                                  staffRoles: ['support'],
                                  roleOptions: { ownerField: 'roleOwner' },
                                  fields: { title: { type: 'string' } },
                              }
                            : h.kind === 'ticket-noop-allowed'
                              ? ({
                                    staffRoles: ['support'],
                                    fields: { title: { type: 'string' } },
                                    transitions: { open: ['in_progress'], resolved: undefined },
                                    allowNoopTransition: true,
                                } as never)
                              : ({
                                    staffRoles: ['support'],
                                    adminRoles: ['admin'],
                                    ownerField: 'topOwner',
                                    roleOptions: { ownerField: 'roleOwner' },
                                    onUserDelete: 'restrict',
                                    schema: { modelName: 'tkt', fields: { state: { fieldName: 'ticket_state' } } },
                                    fields: { title: { type: 'string' } },
                                    transitions: { open: ['in_progress'], closed: undefined },
                                    allowNoopTransition: false,
                                    idempotency: false,
                                    validate: testStandardValidator,
                                    hooks: { create: { after: () => {} } },
                                    rateLimitScope: () => 'rl-tkt',
                                    access: { delete: undefined },
                                } as never),
                )
                return inspectModel(t)
            }),
        )
    },
    check: traceCheck('presets/states-references-and-models'),
    calibrations: [
        {
            name: 'publicForm omitting both anonymousScope and idempotency: false must throw',
            law: 'presets/states-references-and-models',
            history: { constructed: 'public-form-neither-err' },
            corrupt: (trace) => replaceAt(trace, 'preset', () => ({ returned: {} })),
        },
        {
            name: 'ticketWorkflow must deny update for record owner who is not staff',
            law: 'presets/states-references-and-models',
            history: { constructed: 'ticket-workflow-full' },
            corrupt: (trace) =>
                replaceAt(trace, 'preset', (v) =>
                    v && typeof v === 'object' && 'returned' in v
                        ? { returned: { ...(v.returned as Record<string, unknown>), updateOwnerOpen: true } }
                        : v,
                ),
        },
    ],
})
