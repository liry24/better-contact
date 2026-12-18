/*
This oracle owns `packages/better-feedback/src/schema.ts`: merging shared defaults (`mergeModelDefaults`), validating
and compiling feedback models into Better Auth database tables (`buildSchema`, `applicationFields`), validating inputs
and normalization limits (`object`, `normalizeFieldValue`, `storageValue`, `checkSize`), preparing write payloads with
single-shot defaults/validators (`prepare`, `validateOmittedFields`), and filtering/validating read projections (`present`).

```ts
const merged = mergeModelDefaults(defaults, models)
const tables = buildSchema(merged)
const prepared = await prepare(fields, input, 'create', false, 16_384, defaultsTracker)
const presented = await present(fields, storedRow)
```

Why a simple object merge or JSON stringify breaks here: native `defaultValue` and `onUpdate` factories run inside Better
Auth adapters if omitted, so `prepare` materializes them once on create/update unless replaying an idempotent key (where
deferred input validators run only on mismatch via `validateOmittedFields`), while `applicationFields` decodes JSON array/object
columns after running user `output` transforms and rejects bare string JSON roots. `normalizeFieldValue` also enforces
plain/null-prototype objects, 20-level JSON depth, 10,000-node budgets (counting stripped `undefined` keys), and absence of
polluting own keys (`__proto__`, `prototype`, `constructor`), sparse slots, or getters.

The laws.
1. `schema/defaults-validation-and-plugin-tables`: `fail`, `tableName`, `validateStateKey`, `recordFields`, `modelFields`,
   `mergeModelDefaults`, and `buildSchema` validate defaults, model/table/state/field names, normalized `camelCase`/`snake_case`
   column uniqueness, validator/transform rules, and base field overrides while wrapping `applicationFields` transforms to decode
   stored JSON columns and preserve native storage attributes.
2. `schema/normalization-storage-and-size`: `object`, `normalizeFieldValue`, `storageValue`, and `checkSize` distinguish plain
   and null-prototype records from class/exotic objects, coerce date strings and canonicalize JSON up to depth 20 / 10,000 nodes,
   check native DB storage compatibility, and enforce UTF-8 byte limits before throwing `400 FEEDBACK_FIELDS` or `FEEDBACK_SIZE`.
3. `schema/prepare-omitted-and-present`: `prepare`, `validateOmittedFields`, and `present` validate objects/sizes, reject
   unknown or unmanaged fields unless `managed: true`, materialize `defaultValue`/`onUpdate` once per operation (deferring
   replay validators cleanly), enforce `validate`/`validator.input` and storage checks, omit `returned: false` fields, and fail
   closed with `500 FEEDBACK_OUTPUT` if output validation fails or throws.

How the oracle knows.
Independent pure reference functions in this file validate model definitions, JSON trees, column normalization, prepare/replay
steps, and read projections directly from each history plan and compare serialized traces against `schema.ts`.

Limits.
Runtime adapter persistence and HTTP/API wiring are owned by `list-and-pagination`, `service-transitions`, and `plugin-endpoints`.
*/
import { oracleProperty } from '@tanstack/oracles'

import type { FeedbackFields, FeedbackModel } from '../../packages/better-feedback/src/types'
import {
    errorClass,
    fc,
    outcome,
    replaceAt,
    SEEDS,
    serializeValue,
    settled,
    toOutcome,
    traceCheck,
    type Entry,
    type Observe,
} from './support'

function tryCall<T>(observe: Observe, checkpoint: string, run: () => T): T | undefined {
    try {
        return run()
    } catch (error) {
        observe(checkpoint, toOutcome(error))
        return undefined
    }
}

type SchemaModule = typeof import('../../packages/better-feedback/src/schema')

async function loadSchemaModule(observe: Observe): Promise<SchemaModule | undefined> {
    try {
        return await import('../../packages/better-feedback/src/schema')
    } catch (error) {
        observe('module load', { threw: errorClass(error) })
        return undefined
    }
}

function makeStandardSchema(
    fn: (value: unknown) => { value: unknown } | { issues: readonly { message: string }[] } | 'throw',
    isAsync = false,
): NonNullable<FeedbackModel['validate']> {
    return {
        '~standard': {
            version: 1,
            vendor: 'oracle',
            validate(value: unknown) {
                if (isAsync) {
                    return Promise.resolve().then(() => {
                        const res = fn(value)
                        if (res === 'throw') throw new Error('async validator boom')
                        return res
                    })
                }
                const res = fn(value)
                if (res === 'throw') throw new Error('sync validator boom')
                return res
            },
        },
    }
}

function failOutcomeRef(code: string, message: string, statusCode = 400) {
    return {
        threw: 'APIError',
        statusCode,
        code: `FEEDBACK_${code}`,
        message,
    }
}

const staticRateFn = () => 'anon'
const staticAccessFn = () => true
const staticListAccessFn = () => false as const
const staticBeforeCreate = () => {}
const staticAfterCreate = () => {}
const staticBeforeUpdate = () => {}
const staticFnStandardSchema = Object.assign(() => {}, {
    '~standard': { version: 1 as const, vendor: 'oracle', validate: (v: unknown) => ({ value: v }) },
})

class CustomClass {
    readonly tag = 'custom'
}

// =============================================================================
// Property 1: schema/defaults-validation-and-plugin-tables
// =============================================================================

type DefaultsBuildScenario =
    | 'valid-minimal'
    | 'valid-defaults-and-transforms'
    | 'valid-base-overrides'
    | 'valid-enum-and-no-idempotency'
    | 'fail-helper-statuses'
    | 'merge-bad-defaults-kind'
    | 'merge-defaults-modelname'
    | 'merge-defaults-schema-unknown'
    | 'merge-defaults-bad-parts'
    | 'merge-bad-models-and-model-parts'
    | 'build-bad-models-shape'
    | 'build-bad-model-names'
    | 'build-namespace-and-table-collisions'
    | 'build-bad-states'
    | 'build-bad-validate-and-base'
    | 'build-column-collisions'
    | 'build-bad-fields-and-options'
    | 'transform-edge-cases'

interface DefaultsBuildHistory {
    readonly kind: 'defaults-build'
    readonly scenario: DefaultsBuildScenario
    readonly modelSlug: string
    readonly includeUserTransform: boolean
}

const DEFAULTS_BUILD_SCENARIOS: readonly DefaultsBuildScenario[] = [
    'valid-minimal',
    'valid-defaults-and-transforms',
    'valid-base-overrides',
    'valid-enum-and-no-idempotency',
    'fail-helper-statuses',
    'merge-bad-defaults-kind',
    'merge-defaults-modelname',
    'merge-defaults-schema-unknown',
    'merge-defaults-bad-parts',
    'merge-bad-models-and-model-parts',
    'build-bad-models-shape',
    'build-bad-model-names',
    'build-namespace-and-table-collisions',
    'build-bad-states',
    'build-bad-validate-and-base',
    'build-column-collisions',
    'build-bad-fields-and-options',
    'transform-edge-cases',
]

function makeDefaultsBuildScenarioEntry(
    name: string,
    scenario: DefaultsBuildScenario,
    overrides: Partial<Omit<DefaultsBuildHistory, 'kind' | 'scenario'>> = {},
) {
    return {
        name,
        enters: [scenario] as readonly DefaultsBuildScenario[],
        build: (base: DefaultsBuildHistory): DefaultsBuildHistory => ({
            ...base,
            scenario,
            ...overrides,
        }),
    }
}

function cleanListRef(list: Record<string, unknown> | undefined) {
    if (!list) return undefined
    const out: Record<string, unknown> = {}
    for (const key of ['filters', 'orderBy', 'search', 'count']) {
        if (list[key] !== undefined) out[key] = list[key]
    }
    return out
}

async function runTransformCheck(
    field:
        | {
              readonly transform?: {
                  readonly input?: (v: unknown) => unknown
                  readonly output?: (v: unknown) => unknown
              }
          }
        | undefined,
    value: unknown,
    mode: 'input' | 'output',
) {
    const fn = field?.transform?.[mode]
    if (!fn) return { absent: true }
    return await settled(async () => await fn(value))
}

function modelDefaultsBuild(h: DefaultsBuildHistory): Entry[] {
    switch (h.scenario) {
        case 'fail-helper-statuses':
            return [
                ['failDefault', failOutcomeRef('TEST_ONE', 'msg one', 400)],
                ['failConflict', failOutcomeRef('TEST_TWO', 'msg two', 409)],
                ['failForbidden', failOutcomeRef('TEST_THREE', 'msg three', 403)],
                ['failNotFound', failOutcomeRef('TEST_FOUR', 'msg four', 404)],
                ['failServer', failOutcomeRef('TEST_FIVE', 'msg five', 500)],
                ['tableName', { returned: `feedback_${h.modelSlug}` }],
                ['stateValidMax', { returned: 's'.repeat(64) }],
                ['stateTooLong', { threw: 'Error', message: `Unsafe feedback state: ${'s'.repeat(65)}` }],
                ['stateBadChar', { threw: 'Error', message: 'Unsafe feedback state: bad key' }],
                ['stateReserved', { threw: 'Error', message: 'Unsafe feedback state: constructor' }],
                ['stateNonString', { threw: 'Error', message: 'Unsafe feedback state: 123' }],
            ]

        case 'valid-minimal':
            return [
                ['mergedModelKeys', { returned: [h.modelSlug] }],
                [
                    'tableKeys',
                    {
                        returned: {
                            table: `feedback_${h.modelSlug}`,
                            modelName: `feedback_${h.modelSlug}`,
                            fields: [
                                'submissionToken',
                                'submissionFingerprint',
                                'userId',
                                'state',
                                'revision',
                                'createdAt',
                                'updatedAt',
                                'note',
                            ],
                        },
                    },
                ],
                [
                    'recordAndModelFields',
                    {
                        returned: {
                            rec: ['id', 'userId', 'state', 'revision', 'createdAt', 'updatedAt', 'note'],
                            mod: [
                                'submissionToken',
                                'submissionFingerprint',
                                'userId',
                                'state',
                                'revision',
                                'createdAt',
                                'updatedAt',
                            ],
                        },
                    },
                ],
                [
                    'baseAndSubmissionMeta',
                    {
                        returned: {
                            baseFields: {
                                createdAt: { input: false, type: 'date' },
                                revision: { input: false, type: 'number' },
                                state: { index: true, input: false, type: 'string' },
                                updatedAt: { input: false, type: 'date' },
                                userId: { index: true, input: false, required: false, type: 'string' },
                            },
                            submissionFields: {
                                submissionFingerprint: {
                                    input: false,
                                    required: false,
                                    returned: false,
                                    type: 'string',
                                },
                                submissionToken: {
                                    input: false,
                                    required: false,
                                    returned: false,
                                    type: 'string',
                                    unique: true,
                                },
                            },
                            recMeta: {
                                createdAt: { input: false, type: 'date' },
                                id: { type: 'string' },
                                note: { type: 'string' },
                                revision: { input: false, type: 'number' },
                                state: { index: true, input: false, type: 'string' },
                                updatedAt: { input: false, type: 'date' },
                                userId: { index: true, input: false, required: false, type: 'string' },
                            },
                            tblMeta: {
                                createdAt: { input: false, type: 'date' },
                                note: { type: 'string' },
                                revision: { input: false, type: 'number' },
                                state: { index: true, input: false, type: 'string' },
                                submissionFingerprint: {
                                    input: false,
                                    required: false,
                                    returned: false,
                                    type: 'string',
                                },
                                submissionToken: {
                                    input: false,
                                    required: false,
                                    returned: false,
                                    type: 'string',
                                    unique: true,
                                },
                                updatedAt: { input: false, type: 'date' },
                                userId: { index: true, input: false, required: false, type: 'string' },
                            },
                        },
                    },
                ],
                ['plainScalarHasNoTransform', { returned: { absent: true } }],
            ]

        case 'valid-defaults-and-transforms': {
            const listOut = cleanListRef({
                filters: ['note', 'extra'],
                orderBy: ['createdAt'],
                search: ['note'],
                count: false,
            })
            return [
                [
                    'mergedCheck',
                    {
                        returned: {
                            modelKeys: [h.modelSlug],
                            list: listOut,
                            hasRateScope: true,
                            hasBeforeCreateHook: true,
                            hasAfterCreateHook: true,
                            userIdFieldName: 'uid',
                            stateKeys: ['open', 'closed'],
                        },
                    },
                ],
                [
                    'tableCheck',
                    {
                        returned: {
                            table: `feedback_${h.modelSlug}`,
                            fields: [
                                'submissionToken',
                                'submissionFingerprint',
                                'userId',
                                'state',
                                'revision',
                                'createdAt',
                                'updatedAt',
                                'note',
                                'payload',
                                'tags',
                                'nums',
                            ],
                        },
                    },
                ],
                ['jsonInputWrapped', { returned: h.includeUserTransform ? 'u:{"a":1}' : { a: 1 } }],
                ['jsonOutputValid', { returned: { parsed: true } }],
                ['jsonOutputNonString', { returned: [1, 2] }],
                ['jsonOutputNull', { returned: null }],
                [
                    'jsonOutputRejectStringRoot',
                    { threw: 'Error', message: 'Feedback JSON root strings require a native string field' },
                ],
                ['jsonOutputRejectBadJson', { threw: 'SyntaxError' }],
                ['tagsOutputValid', { returned: ['x', 'y'] }],
                ['numsOutputValid', { returned: [1, 2] }],
                ['scalarUserTransform', { returned: { in: 'in:v', out: 'out:in:v' } }],
                [
                    'inheritDefaultsOnly',
                    {
                        returned: {
                            states: { closed: {}, open: { default: true } },
                            schema: { modelName: 'custom_inherit' },
                            list: { filters: ['a'] },
                            idempotency: { anonymousScope: '[Function]' },
                            hasRateScope: true,
                            hasAccessRead: true,
                            updateBefore: true,
                            deleteAfter: true,
                            readPresent: false,
                        },
                    },
                ],
                [
                    'modelOverridesDefaultsPartial',
                    {
                        returned: {
                            idempotency: false,
                            list: { count: true, filters: ['note'] },
                            accessKeys: ['list', 'create'],
                            createBefore: true,
                            createAfter: false,
                            readAfter: true,
                            undefStatesUndefinedDefaults: true,
                            emptyDefaultsSchemaNoModelSchema: true,
                            onlyModelList: { count: true },
                            emptyDefaultHooksPartialModelHooks: true,
                        },
                    },
                ],
            ]
        }

        case 'valid-base-overrides':
            return [
                [
                    'mergedBaseCheck',
                    {
                        returned: {
                            modelName: 'custom_feedback_tbl',
                            userIdFieldName: 'actor_id',
                            userIdRef: { model: 'user', field: 'id', onDelete: 'cascade' },
                            stateFieldName: 'workflow_state',
                            defaultCountKept: true,
                        },
                    },
                ],
                [
                    'tableBaseCheck',
                    {
                        returned: {
                            table: `feedback_${h.modelSlug}`,
                            modelName: 'custom_feedback_tbl',
                            userIdCol: 'actor_id',
                            stateCol: 'workflow_state',
                            hasResolve: true,
                        },
                    },
                ],
                [
                    'modelFieldsZeroDefaultAndFalse',
                    {
                        returned: [
                            'submissionToken',
                            'submissionFingerprint',
                            'userId',
                            'state',
                            'revision',
                            'createdAt',
                            'updatedAt',
                        ],
                    },
                ],
                ['baseOverrideVariantsBuild', { returned: [`feedback_${h.modelSlug}`] }],
            ]

        case 'valid-enum-and-no-idempotency':
            return [
                [
                    'tableNoIdem',
                    {
                        returned: {
                            table: `feedback_${h.modelSlug}`,
                            fields: [
                                'userId',
                                'state',
                                'revision',
                                'createdAt',
                                'updatedAt',
                                'submission_token',
                                'kind',
                            ],
                            rec: [
                                'id',
                                'userId',
                                'state',
                                'revision',
                                'createdAt',
                                'updatedAt',
                                'submission_token',
                                'kind',
                            ],
                            mod: ['userId', 'state', 'revision', 'createdAt', 'updatedAt'],
                        },
                    },
                ],
                ['validIdempotencyWithBothFns', { returned: [`feedback_${h.modelSlug}`] }],
                ['validateWithoutValidatorOk', { returned: { count: 9, hasFields: true } }],
            ]

        case 'merge-bad-defaults-kind':
            return [
                ['nullDefaults', { threw: 'Error', message: 'Unsupported feedback defaults configuration' }],
                ['arrayDefaults', { threw: 'Error', message: 'Unsupported feedback defaults configuration' }],
            ]

        case 'merge-defaults-modelname':
            return [
                ['defaultsModelName', { threw: 'Error', message: 'Feedback defaults.schema cannot specify modelName' }],
                ['defaultsModelNameUndefinedOk', { returned: [h.modelSlug] }],
            ]

        case 'merge-defaults-schema-unknown':
            return [
                [
                    'defaultsSchemaUnknown',
                    { threw: 'Error', message: 'Unsupported feedback defaults.schema configuration' },
                ],
            ]

        case 'merge-defaults-bad-parts':
            return [
                [
                    'badSchemaFields',
                    {
                        returned: {
                            [h.modelSlug]: {
                                states: { open: { default: true }, closed: {} },
                                fields: {},
                                schema: { fields: {} },
                            },
                        },
                    },
                ],
                ['badStates', { threw: 'Error', message: 'Unsupported feedback defaults.states configuration' }],
                ['badList', { threw: 'Error', message: 'Unsupported feedback defaults.list configuration' }],
                ['badAccess', { threw: 'Error', message: 'Unsupported feedback defaults.access configuration' }],
                ['badHooks', { threw: 'Error', message: 'Unsupported feedback defaults.hooks configuration' }],
                [
                    'badRateLimit',
                    { threw: 'Error', message: 'Unsupported feedback defaults.rateLimitScope configuration' },
                ],
                [
                    'badDefaultsSchemaObj',
                    { threw: 'Error', message: 'Unsupported feedback defaults.schema configuration' },
                ],
            ]

        case 'merge-bad-models-and-model-parts':
            return [
                ['badModelsArray', { threw: 'Error', message: 'Feedback models must be an object' }],
                [
                    'badModelEntry',
                    { threw: 'Error', message: `Unsupported feedback model configuration: ${h.modelSlug}` },
                ],
                [
                    'badModelSchema',
                    { threw: 'Error', message: `Unsupported feedback schema configuration: ${h.modelSlug}` },
                ],
                [
                    'badModelList',
                    { threw: 'Error', message: `Unsupported feedback list configuration: ${h.modelSlug}` },
                ],
                [
                    'badModelAccess',
                    {
                        returned: {
                            [h.modelSlug]: {
                                states: { open: { default: true }, closed: {} },
                                fields: {},
                                access: 1,
                            },
                        },
                    },
                ],
                [
                    'badModelHooks',
                    {
                        returned: {
                            [h.modelSlug]: {
                                states: { open: { default: true }, closed: {} },
                                fields: {},
                                hooks: 1,
                            },
                        },
                    },
                ],
                [
                    'badHooksOp',
                    {
                        returned: {
                            [h.modelSlug]: {
                                states: { open: { default: true }, closed: {} },
                                fields: {},
                                hooks: { create: [] },
                            },
                        },
                    },
                ],
            ]

        case 'build-bad-models-shape':
            return [
                ['emptyModels', { threw: 'Error', message: 'Feedback requires at least one model' }],
                ['arrayModels', { threw: 'Error', message: 'Feedback requires at least one model' }],
                ['nullModels', { threw: 'TypeError', message: 'Cannot convert undefined or null to object' }],
            ]

        case 'build-bad-model-names':
            return [
                ['maxLen39Ok', { returned: [`feedback_${'a'.repeat(39)}`] }],
                ['maxLen40WithTblOk', { returned: [`feedback_${'a'.repeat(40)}`] }],
                ['len41Fail', { threw: 'Error', message: `Unsafe feedback model: ${'a'.repeat(41)}` }],
                ['camelNameFail', { threw: 'Error', message: 'Unsafe feedback model: badModel' }],
                ['digitSnakeFail', { threw: 'Error', message: 'Unsafe feedback model: a_1' }],
                ['reservedNamespaceFail', { threw: 'Error', message: 'Unsafe feedback model: to_string' }],
                ['reservedCreateFail', { threw: 'Error', message: 'Unsafe feedback model: create' }],
                ['protoKeyFail', { threw: 'Error', message: 'Unsafe feedback model: __proto__' }],
            ]

        case 'build-namespace-and-table-collisions':
            return [
                ['explicitTableCollision', { threw: 'Error', message: 'Unsafe or colliding feedback table: dup_tbl' }],
                [
                    'implicitVsExplicitTableCollision',
                    { threw: 'Error', message: 'Unsafe or colliding feedback table: feedback_alpha' },
                ],
                ['reservedTableUser', { threw: 'Error', message: 'Unsafe or colliding feedback table: user' }],
                ['maxTable48Ok', { returned: ['feedback_alpha'] }],
                ['table49Fail', { threw: 'Error', message: `Unsafe or colliding feedback table: ${'t'.repeat(49)}` }],
                ['tableBadCharFail', { threw: 'Error', message: 'Unsafe or colliding feedback table: bad-table' }],
            ]

        case 'build-bad-states':
            return [
                ['missingStates', { threw: 'Error', message: `Feedback ${h.modelSlug} requires at least one state` }],
                [
                    'badStatesTypeArr',
                    { threw: 'Error', message: `Feedback ${h.modelSlug} requires at least one state` },
                ],
                [
                    'badStatesNonEmptyArr',
                    { threw: 'Error', message: `Feedback ${h.modelSlug} requires at least one state` },
                ],
                ['emptyStates', { threw: 'Error', message: `Feedback ${h.modelSlug} requires at least one state` }],
                [
                    'badStateDef',
                    { threw: 'Error', message: `Feedback ${h.modelSlug} requires exactly one default state` },
                ],
                ['badStateKeyInStates', { threw: 'Error', message: 'Unsafe feedback state: bad key' }],
                [
                    'zeroDefault',
                    { threw: 'Error', message: `Feedback ${h.modelSlug} requires exactly one default state` },
                ],
                [
                    'twoDefaults',
                    { threw: 'Error', message: `Feedback ${h.modelSlug} requires exactly one default state` },
                ],
            ]

        case 'build-bad-validate-and-base':
            return [
                [
                    'badModelValidate',
                    { threw: 'Error', message: `Unsupported feedback validate configuration: ${h.modelSlug}` },
                ],
                [
                    'validatePrimitiveStr',
                    { threw: 'Error', message: `Unsupported feedback validate configuration: ${h.modelSlug}` },
                ],
                [
                    'validateNull',
                    { threw: 'Error', message: `Unsupported feedback validate configuration: ${h.modelSlug}` },
                ],
                [
                    'validateStdNotObj',
                    { threw: 'Error', message: `Unsupported feedback validate configuration: ${h.modelSlug}` },
                ],
                [
                    'validateStdNull',
                    { threw: 'Error', message: `Unsupported feedback validate configuration: ${h.modelSlug}` },
                ],
                [
                    'validateStdNoVersion',
                    { threw: 'Error', message: `Unsupported feedback validate configuration: ${h.modelSlug}` },
                ],
                [
                    'validateStdVersion2',
                    { threw: 'Error', message: `Unsupported feedback validate configuration: ${h.modelSlug}` },
                ],
                [
                    'validateStdNoValidate',
                    { threw: 'Error', message: `Unsupported feedback validate configuration: ${h.modelSlug}` },
                ],
                [
                    'validateStdValidateNotFn',
                    { threw: 'Error', message: `Unsupported feedback validate configuration: ${h.modelSlug}` },
                ],
                ['validateFnWithStandardOk', { returned: [`feedback_${h.modelSlug}`] }],
                [
                    'unsupportedBaseKey',
                    { threw: 'Error', message: 'Unsupported feedback base field override: unknownBase' },
                ],
                ['refsOnStateFail', { threw: 'Error', message: 'Unsupported feedback base field override: state' }],
                ['nonObjSchemaFields', { returned: [`feedback_${h.modelSlug}`] }],
                ['undefinedBaseOverrideOk', { returned: [`feedback_${h.modelSlug}`] }],
                [
                    'badRefModel',
                    {
                        threw: 'Error',
                        message: 'Feedback userId must reference user.id with a supported deletion action',
                    },
                ],
                [
                    'badRefField',
                    {
                        threw: 'Error',
                        message: 'Feedback userId must reference user.id with a supported deletion action',
                    },
                ],
                [
                    'badRefAction',
                    {
                        threw: 'Error',
                        message: 'Feedback userId must reference user.id with a supported deletion action',
                    },
                ],
                ['badBaseFieldName', { threw: 'Error', message: 'Unsafe feedback base field mapping' }],
            ]

        case 'build-column-collisions':
            return [
                ['snakeCamelFields', { threw: 'Error', message: 'Unsafe or colliding feedback field: foo_bar' }],
                ['customFieldNameCollision', { threw: 'Error', message: 'Unsafe or colliding feedback field: other' }],
                ['idColCollision', { threw: 'Error', message: 'Unsafe or colliding feedback field: custom' }],
                [
                    'submissionColCollision',
                    { threw: 'Error', message: 'Unsafe or colliding feedback field: submission_token' },
                ],
                ['baseOverrideCollision', { threw: 'Error', message: 'Colliding feedback base field mappings' }],
                ['badFieldKey', { threw: 'Error', message: 'Unsafe or colliding feedback field: bad-key' }],
                ['badFieldCol', { threw: 'Error', message: 'Unsafe or colliding feedback field: x' }],
                ['caseLogicalCollision', { threw: 'Error', message: 'Unsafe or colliding feedback field: MYKEY' }],
                ['reservedPhysicalToString', { threw: 'Error', message: 'Unsafe or colliding feedback field: x' }],
                ['reservedPhysicalCtor', { threw: 'Error', message: 'Unsafe or colliding feedback field: x' }],
                ['mixedCaseCoreKeyLower', { threw: 'Error', message: 'Unsafe or colliding feedback field: userid' }],
                [
                    'submissionTokenLogicalCollision',
                    { threw: 'Error', message: 'Unsafe or colliding feedback field: submissiontoken' },
                ],
                ['submissionTokenNoIdempotencyOk', { returned: [`feedback_${h.modelSlug}`] }],
            ]

        case 'build-bad-fields-and-options':
            return [
                ['nonObjFields', { threw: 'TypeError', message: 'Cannot convert undefined or null to object' }],
                ['reservedFieldName', { threw: 'Error', message: 'Unsafe or colliding feedback field: state' }],
                ['badFieldDef', { threw: 'Error', message: 'Unsupported feedback storage mapping: x' }],
                ['bigintRejected', { threw: 'Error', message: 'Unsupported feedback storage mapping: x' }],
                ['emptyEnumRejected', { threw: 'Error', message: 'Unsupported feedback storage mapping: x' }],
                ['emptyEnumElemRejected', { threw: 'Error', message: 'Unsupported feedback storage mapping: x' }],
                ['badTypeRejected', { threw: 'Error', message: 'Unsupported feedback storage mapping: x' }],
                ['bothValidateAndInput', { threw: 'Error', message: 'Conflicting feedback input validators: x' }],
                [
                    'resolveWithoutInputFalse',
                    { threw: 'Error', message: 'Feedback resolve requires input: false on field: x' },
                ],
                ['resolveNotFn', { threw: 'Error', message: 'Unsupported feedback resolve configuration: x' }],
                [
                    'managedMissingDefault',
                    { threw: 'Error', message: 'Required managed feedback field needs a default or resolve: x' },
                ],
                ['badIdempotencyObj', { threw: 'Error', message: 'Unsupported feedback idempotency configuration' }],
                ['badIdempotencyReplay', { threw: 'Error', message: 'Unsupported feedback idempotency configuration' }],
                ['badIdempotencyAnon', { threw: 'Error', message: 'Unsupported feedback idempotency configuration' }],
                [
                    'badIdempotencyUnknownKey',
                    { threw: 'Error', message: 'Unsupported feedback idempotency configuration' },
                ],
                [
                    'badRateLimitScope',
                    { threw: 'Error', message: `Unsupported feedback rateLimitScope configuration: ${h.modelSlug}` },
                ],
            ]

        case 'transform-edge-cases':
            return [
                ['jsonPassthroughInputWithoutUser', { returned: { absent: true } }],
                ['jsonEmptyTransformObjOutputWrapped', { returned: { a: 1 } }],
                ['jsonOutputEmptyStringThrows', { threw: 'SyntaxError' }],
                ['jsonOutputBooleanStringOk', { returned: true }],
                ['jsonOutputNumberStringOk', { returned: 42 }],
                ['jsonOutputNullStringOk', { returned: null }],
                [
                    'jsonOutputStringRootFail',
                    { threw: 'Error', message: 'Feedback JSON root strings require a native string field' },
                ],
                ['scalarTransformInputOnly', { returned: { inRes: 'X', outAbsent: true } }],
            ]

        default:
            throw new Error(`Unhandled scenario: ${String(h.scenario)}`)
    }
}

oracleProperty({
    id: 'schema/defaults-validation-and-plugin-tables',
    owns: ['packages/better-feedback/src/schema.ts'],
    work: { ratio: 1.05 },
    law: {
        statement:
            'For every defaults/model configuration, `fail`, `tableName`, `validateStateKey`, `recordFields`, `modelFields`, `mergeModelDefaults`, and `buildSchema` validate identifiers, column uniqueness, states, validators, and base overrides while compiling native Better Auth tables with wrapped JSON/scalar transforms.',
        authority:
            'test/integration/feedback.test.ts and repository schema security contract (no migration bypass or column collision)',
        limits: 'Adapter persistence and HTTP/API wiring are owned by `list-and-pagination`, `service-transitions`, and `plugin-endpoints`.',
    },
    histories: {
        arbitrary: fc.record<DefaultsBuildHistory>({
            kind: fc.constant('defaults-build'),
            scenario: fc.constantFrom(...DEFAULTS_BUILD_SCENARIOS),
            modelSlug: fc.constantFrom('ticket', 'bug_report', 'quick_note'),
            includeUserTransform: fc.boolean(),
        }),
        states: DEFAULTS_BUILD_SCENARIOS,
        fixedSeeds: SEEDS,
        runs: 40,
        constructed: [
            makeDefaultsBuildScenarioEntry('valid-minimal', 'valid-minimal'),
            makeDefaultsBuildScenarioEntry('valid-defaults-and-transforms', 'valid-defaults-and-transforms', {
                includeUserTransform: true,
            }),
            makeDefaultsBuildScenarioEntry('valid-base-overrides', 'valid-base-overrides'),
            makeDefaultsBuildScenarioEntry('valid-enum-and-no-idempotency', 'valid-enum-and-no-idempotency'),
            makeDefaultsBuildScenarioEntry('fail-helper-statuses', 'fail-helper-statuses'),
            makeDefaultsBuildScenarioEntry('merge-bad-defaults-kind', 'merge-bad-defaults-kind'),
            makeDefaultsBuildScenarioEntry('merge-defaults-modelname', 'merge-defaults-modelname'),
            makeDefaultsBuildScenarioEntry('merge-defaults-schema-unknown', 'merge-defaults-schema-unknown'),
            makeDefaultsBuildScenarioEntry('merge-defaults-bad-parts', 'merge-defaults-bad-parts'),
            makeDefaultsBuildScenarioEntry('merge-bad-models-and-model-parts', 'merge-bad-models-and-model-parts'),
            makeDefaultsBuildScenarioEntry('build-bad-models-shape', 'build-bad-models-shape'),
            makeDefaultsBuildScenarioEntry('build-bad-model-names', 'build-bad-model-names'),
            makeDefaultsBuildScenarioEntry(
                'build-namespace-and-table-collisions',
                'build-namespace-and-table-collisions',
            ),
            makeDefaultsBuildScenarioEntry('build-bad-states', 'build-bad-states'),
            makeDefaultsBuildScenarioEntry('build-bad-validate-and-base', 'build-bad-validate-and-base'),
            makeDefaultsBuildScenarioEntry('build-column-collisions', 'build-column-collisions'),
            makeDefaultsBuildScenarioEntry('build-bad-fields-and-options', 'build-bad-fields-and-options'),
            makeDefaultsBuildScenarioEntry('transform-edge-cases', 'transform-edge-cases', {
                includeUserTransform: false,
            }),
        ],
    },
    reached: (h) => [h.scenario],
    model: modelDefaultsBuild,
    driver: async (h, observe) => {
        const s = await loadSchemaModule(observe)
        if (!s) return

        const baseStates = { open: { default: true }, closed: {} }

        switch (h.scenario) {
            case 'fail-helper-statuses': {
                observe(
                    'failDefault',
                    outcome(() => s.fail('TEST_ONE', 'msg one')),
                )
                observe(
                    'failConflict',
                    outcome(() => s.fail('TEST_TWO', 'msg two', 'CONFLICT')),
                )
                observe(
                    'failForbidden',
                    outcome(() => s.fail('TEST_THREE', 'msg three', 'FORBIDDEN')),
                )
                observe(
                    'failNotFound',
                    outcome(() => s.fail('TEST_FOUR', 'msg four', 'NOT_FOUND')),
                )
                observe(
                    'failServer',
                    outcome(() => s.fail('TEST_FIVE', 'msg five', 'INTERNAL_SERVER_ERROR')),
                )
                observe(
                    'tableName',
                    outcome(() => s.tableName(h.modelSlug)),
                )
                observe(
                    'stateValidMax',
                    outcome(() => s.validateStateKey('s'.repeat(64))),
                )
                observe(
                    'stateTooLong',
                    outcome(() => s.validateStateKey('s'.repeat(65))),
                )
                observe(
                    'stateBadChar',
                    outcome(() => s.validateStateKey('bad key')),
                )
                observe(
                    'stateReserved',
                    outcome(() => s.validateStateKey('constructor')),
                )
                observe(
                    'stateNonString',
                    outcome(() => s.validateStateKey(123 as never)),
                )
                return
            }

            case 'valid-minimal': {
                const models: Record<string, FeedbackModel> = {
                    [h.modelSlug]: {
                        states: baseStates,
                        fields: { note: { type: 'string' } },
                    },
                }
                const merged = tryCall(observe, 'mergedModelKeys', () => s.mergeModelDefaults(undefined, models))
                if (!merged) return
                observe('mergedModelKeys', { returned: Object.keys(merged) })
                const tables = tryCall(observe, 'tableKeys', () => s.buildSchema(merged))
                if (!tables) return
                const tbl = tables[`feedback_${h.modelSlug}`]!
                observe('tableKeys', {
                    returned: {
                        table: `feedback_${h.modelSlug}`,
                        modelName: tbl.modelName,
                        fields: tbl.fields ? Object.keys(tbl.fields) : undefined,
                    },
                })
                if (!tbl.fields) return
                const m = merged[h.modelSlug]!
                const recFields = tryCall(observe, 'recordAndModelFields', () => s.recordFields(m.fields))
                const modFields = recFields
                    ? tryCall(observe, 'recordAndModelFields', () => s.modelFields(m))
                    : undefined
                if (!recFields || !modFields) return
                observe('recordAndModelFields', {
                    returned: {
                        rec: Object.keys(recFields),
                        mod: Object.keys(modFields),
                    },
                })
                observe('baseAndSubmissionMeta', {
                    returned: {
                        baseFields: serializeValue(s.baseFields),
                        submissionFields: serializeValue(s.submissionFields),
                        recMeta: serializeValue(recFields),
                        tblMeta: serializeValue(tbl.fields),
                    },
                })
                observe('plainScalarHasNoTransform', {
                    returned: tbl.fields.note?.transform ? { present: true } : { absent: true },
                })
                return
            }

            case 'valid-defaults-and-transforms': {
                const defaults = {
                    schema: { fields: { userId: { fieldName: 'uid' } } },
                    list: { filters: ['note'], orderBy: ['createdAt'], count: false, search: undefined },
                    states: { open: { default: true }, closed: {} },
                    access: { read: staticAccessFn },
                    hooks: { create: { before: staticBeforeCreate } },
                    rateLimitScope: staticRateFn,
                }
                const models = {
                    [h.modelSlug]: {
                        list: { filters: ['note', 'extra'], search: ['note'], count: undefined },
                        hooks: { create: { after: staticAfterCreate } },
                        access: { create: staticAccessFn },
                        states: { open: { default: true }, closed: {} },
                        fields: {
                            note: {
                                type: 'string' as const,
                                transform: {
                                    input: (val: string) => `in:${val}`,
                                    output: (val: unknown) => `out:${String(val)}`,
                                },
                            },
                            payload: {
                                type: 'json' as const,
                                transform: h.includeUserTransform
                                    ? {
                                          input: (val: unknown) => `u:${JSON.stringify(val)}`,
                                          output: (val: unknown) =>
                                              typeof val === 'string' && val.startsWith('u:') ? val.slice(2) : val,
                                      }
                                    : undefined,
                            },
                            tags: { type: 'string[]' as const },
                            nums: { type: 'number[]' as const },
                        },
                    },
                }
                const merged = tryCall(observe, 'mergedCheck', () => s.mergeModelDefaults(defaults, models))
                if (!merged) return
                const tables = tryCall(observe, 'tableCheck', () => s.buildSchema(merged))
                if (!tables) return
                const m = merged[h.modelSlug]!
                const tbl = tables[`feedback_${h.modelSlug}`]!
                observe('mergedCheck', {
                    returned: {
                        modelKeys: Object.keys(merged),
                        list: serializeValue(m.list),
                        hasRateScope: typeof m.rateLimitScope === 'function',
                        hasBeforeCreateHook: m.hooks?.create?.before === staticBeforeCreate,
                        hasAfterCreateHook: m.hooks?.create?.after === staticAfterCreate,
                        userIdFieldName: m.schema?.fields?.userId?.fieldName,
                        stateKeys: Object.keys(m.states),
                    },
                })
                observe('tableCheck', {
                    returned: {
                        table: `feedback_${h.modelSlug}`,
                        fields: Object.keys(tbl.fields),
                    },
                })
                const jsonIn = tbl.fields.payload?.transform?.input
                observe(
                    'jsonInputWrapped',
                    jsonIn ? await settled(async () => await jsonIn({ a: 1 })) : { returned: { a: 1 } },
                )
                observe(
                    'jsonOutputValid',
                    await runTransformCheck(
                        tbl.fields.payload as never,
                        h.includeUserTransform ? 'u:{"parsed":true}' : '{"parsed":true}',
                        'output',
                    ),
                )
                observe('jsonOutputNonString', await runTransformCheck(tbl.fields.payload as never, [1, 2], 'output'))
                observe('jsonOutputNull', await runTransformCheck(tbl.fields.payload as never, null, 'output'))
                observe(
                    'jsonOutputRejectStringRoot',
                    await runTransformCheck(tbl.fields.payload as never, '"bare-string"', 'output'),
                )
                const rejBad = await runTransformCheck(tbl.fields.payload as never, '{invalid', 'output')
                observe('jsonOutputRejectBadJson', 'threw' in rejBad ? { threw: rejBad.threw } : rejBad)
                observe('tagsOutputValid', await runTransformCheck(tbl.fields.tags as never, '["x","y"]', 'output'))
                observe('numsOutputValid', await runTransformCheck(tbl.fields.nums as never, '[1,2]', 'output'))
                const sIn = tbl.fields.note?.transform?.input
                const sOut = tbl.fields.note?.transform?.output
                observe('scalarUserTransform', {
                    returned: {
                        in: sIn ? await sIn('v') : undefined,
                        out: sOut ? await sOut('in:v') : undefined,
                    },
                })
                observe(
                    'inheritDefaultsOnly',
                    outcome(() => {
                        const inh = s.mergeModelDefaults(
                            {
                                schema: {},
                                states: baseStates,
                                list: { filters: ['a'], search: undefined },
                                access: { read: staticAccessFn },
                                hooks: {
                                    update: { before: staticBeforeCreate },
                                    delete: { after: staticAfterCreate },
                                },
                                idempotency: { anonymousScope: staticRateFn },
                                rateLimitScope: staticRateFn,
                            },
                            {
                                [h.modelSlug]: {
                                    schema: { modelName: 'custom_inherit' },
                                    fields: { a: { type: 'string' } },
                                } as never,
                            },
                        )
                        const im = inh[h.modelSlug]!
                        return {
                            states: im.states,
                            schema: im.schema,
                            list: im.list,
                            idempotency: serializeValue(im.idempotency),
                            hasRateScope: im.rateLimitScope === staticRateFn,
                            hasAccessRead: im.access?.read === staticAccessFn,
                            updateBefore: im.hooks?.update?.before === staticBeforeCreate,
                            deleteAfter: im.hooks?.delete?.after === staticAfterCreate,
                            readPresent: im.hooks?.read !== undefined,
                        }
                    }),
                )
                observe(
                    'modelOverridesDefaultsPartial',
                    outcome(() => {
                        const ov = s.mergeModelDefaults(
                            {
                                hooks: {
                                    create: { before: staticBeforeCreate },
                                    read: { after: staticAfterCreate },
                                },
                                list: { count: true },
                                access: { list: staticListAccessFn },
                            },
                            {
                                [h.modelSlug]: {
                                    states: baseStates,
                                    fields: {},
                                    hooks: { create: { before: staticBeforeUpdate } },
                                    idempotency: false as const,
                                    list: { filters: ['note'] },
                                    access: { create: staticAccessFn },
                                },
                            },
                        )
                        const noDefStates = s.mergeModelDefaults(undefined, {
                            [h.modelSlug]: { fields: {} } as never,
                        })
                        const emptyDefSchema = s.mergeModelDefaults(
                            { schema: {} },
                            { [h.modelSlug]: { states: baseStates, fields: {} } },
                        )
                        const onlyModelList = s.mergeModelDefaults(
                            {},
                            {
                                [h.modelSlug]: {
                                    states: baseStates,
                                    fields: {},
                                    list: { count: true, filters: undefined },
                                },
                            },
                        )
                        const partialHooks = s.mergeModelDefaults(
                            { hooks: {} },
                            {
                                [h.modelSlug]: {
                                    states: baseStates,
                                    fields: {},
                                    hooks: {
                                        create: { before: staticBeforeCreate },
                                        update: { after: staticAfterCreate },
                                    },
                                },
                            },
                        )
                        const om = ov[h.modelSlug]!
                        return {
                            idempotency: om.idempotency,
                            list: om.list,
                            accessKeys: om.access ? Object.keys(om.access) : [],
                            createBefore: om.hooks?.create?.before === staticBeforeUpdate,
                            createAfter: om.hooks?.create?.after !== undefined,
                            readAfter: om.hooks?.read?.after === staticAfterCreate,
                            undefStatesUndefinedDefaults: noDefStates[h.modelSlug]?.states === undefined,
                            emptyDefaultsSchemaNoModelSchema:
                                emptyDefSchema[h.modelSlug]?.schema !== undefined &&
                                emptyDefSchema[h.modelSlug]?.schema?.fields === undefined,
                            onlyModelList: serializeValue(onlyModelList[h.modelSlug]?.list),
                            emptyDefaultHooksPartialModelHooks:
                                partialHooks[h.modelSlug]?.hooks?.create?.before === staticBeforeCreate &&
                                partialHooks[h.modelSlug]?.hooks?.update?.after === staticAfterCreate &&
                                partialHooks[h.modelSlug]?.hooks?.create?.after === undefined &&
                                partialHooks[h.modelSlug]?.hooks?.update?.before === undefined,
                        }
                    }),
                )
                return
            }

            case 'valid-base-overrides': {
                const models = {
                    [h.modelSlug]: {
                        schema: {
                            modelName: 'custom_feedback_tbl',
                            fields: {
                                userId: {
                                    fieldName: 'actor_id',
                                    references: { model: 'user' as const, field: 'id', onDelete: 'cascade' as const },
                                },
                                state: { fieldName: 'workflow_state' },
                            },
                        },
                        list: { count: true },
                        states: baseStates,
                        fields: {
                            score: { type: 'number' as const, input: false as const, defaultValue: 0 },
                            flag: { type: 'boolean' as const, input: false as const, resolve: () => true },
                            opt: { type: 'string' as const, input: false as const, required: false as const },
                        },
                    },
                }
                const merged = tryCall(observe, 'mergedBaseCheck', () =>
                    s.mergeModelDefaults({ list: { count: true } }, models),
                )
                if (!merged) return
                const tables = tryCall(observe, 'tableBaseCheck', () => s.buildSchema(merged))
                if (!tables) return
                const tbl = tables[`feedback_${h.modelSlug}`]!
                const m = merged[h.modelSlug]!
                observe('mergedBaseCheck', {
                    returned: {
                        modelName: m.schema?.modelName,
                        userIdFieldName: m.schema?.fields?.userId?.fieldName,
                        userIdRef: m.schema?.fields?.userId?.references,
                        stateFieldName: m.schema?.fields?.state?.fieldName,
                        defaultCountKept: m.list?.count,
                    },
                })
                observe('tableBaseCheck', {
                    returned: {
                        table: `feedback_${h.modelSlug}`,
                        modelName: tbl.modelName,
                        userIdCol: tbl.fields.userId?.fieldName,
                        stateCol: tbl.fields.state?.fieldName,
                        hasResolve: typeof m.fields.flag?.resolve === 'function',
                    },
                })
                observe(
                    'modelFieldsZeroDefaultAndFalse',
                    outcome(() => Object.keys(s.modelFields(m))),
                )
                observe(
                    'baseOverrideVariantsBuild',
                    outcome(() => {
                        for (const onDelete of [undefined, 'set null', 'cascade', 'restrict', 'no action'] as const) {
                            s.buildSchema({
                                [h.modelSlug]: {
                                    states: baseStates,
                                    schema: {
                                        fields: {
                                            userId: {
                                                references:
                                                    onDelete === undefined
                                                        ? { model: 'user', field: 'id' }
                                                        : { model: 'user', field: 'id', onDelete },
                                            },
                                        },
                                    },
                                    fields: {},
                                },
                            })
                        }
                        return Object.keys(s.buildSchema({ [h.modelSlug]: { states: baseStates, fields: {} } }))
                    }),
                )
                return
            }

            case 'valid-enum-and-no-idempotency': {
                const model: FeedbackModel = {
                    idempotency: false,
                    states: baseStates,
                    fields: {
                        submission_token: { type: 'string' },
                        kind: { type: ['bug', 'idea'] },
                    },
                }
                const tables = tryCall(observe, 'tableNoIdem', () => s.buildSchema({ [h.modelSlug]: model }))
                if (!tables) return
                const tbl = tables[`feedback_${h.modelSlug}`]!
                observe('tableNoIdem', {
                    returned: {
                        table: `feedback_${h.modelSlug}`,
                        fields: Object.keys(tbl.fields),
                        rec: Object.keys(s.recordFields(model.fields)),
                        mod: Object.keys(s.modelFields(model)),
                    },
                })
                observe(
                    'validIdempotencyWithBothFns',
                    outcome(() =>
                        Object.keys(
                            s.buildSchema({
                                [h.modelSlug]: {
                                    states: baseStates,
                                    idempotency: { replay: staticAccessFn, anonymousScope: staticRateFn },
                                    fields: {},
                                },
                            }),
                        ),
                    ),
                )
                observe(
                    'validateWithoutValidatorOk',
                    outcome(() => {
                        const res = s.buildSchema({
                            [h.modelSlug]: {
                                states: baseStates,
                                fields: {
                                    vOnly: { type: 'string', validate: makeStandardSchema((v) => ({ value: v })) },
                                    vEmpty: {
                                        type: 'string',
                                        validate: makeStandardSchema((v) => ({ value: v })),
                                        validator: {},
                                    },
                                },
                            },
                        })
                        const f = res[`feedback_${h.modelSlug}`]?.fields
                        return { count: f ? Object.keys(f).length : 0, hasFields: Boolean(f?.vOnly && f?.vEmpty) }
                    }),
                )
                return
            }

            case 'merge-bad-defaults-kind': {
                const models = { [h.modelSlug]: { states: baseStates, fields: {} } }
                observe(
                    'nullDefaults',
                    outcome(() => s.mergeModelDefaults(null as never, models)),
                )
                observe(
                    'arrayDefaults',
                    outcome(() => s.mergeModelDefaults([] as never, models)),
                )
                return
            }

            case 'merge-defaults-modelname': {
                const models = { [h.modelSlug]: { states: baseStates, fields: {} } }
                observe(
                    'defaultsModelName',
                    outcome(() => s.mergeModelDefaults({ schema: { modelName: 'x' } } as never, models)),
                )
                observe(
                    'defaultsModelNameUndefinedOk',
                    outcome(() =>
                        Object.keys(s.mergeModelDefaults({ schema: { modelName: undefined } } as never, models)),
                    ),
                )
                return
            }

            case 'merge-defaults-schema-unknown': {
                const models = { [h.modelSlug]: { states: baseStates, fields: {} } }
                observe(
                    'defaultsSchemaUnknown',
                    outcome(() => s.mergeModelDefaults({ schema: { extra: true } } as never, models)),
                )
                return
            }

            case 'merge-defaults-bad-parts': {
                const models = { [h.modelSlug]: { states: baseStates, fields: {} } }
                observe(
                    'badSchemaFields',
                    outcome(() => s.mergeModelDefaults({ schema: { fields: [] } } as never, models)),
                )
                observe(
                    'badStates',
                    outcome(() => s.mergeModelDefaults({ states: 'bad' } as never, models)),
                )
                observe(
                    'badList',
                    outcome(() => s.mergeModelDefaults({ list: [] } as never, models)),
                )
                observe(
                    'badAccess',
                    outcome(() => s.mergeModelDefaults({ access: 'bad' } as never, models)),
                )
                observe(
                    'badHooks',
                    outcome(() => s.mergeModelDefaults({ hooks: [] } as never, models)),
                )
                observe(
                    'badRateLimit',
                    outcome(() => s.mergeModelDefaults({ rateLimitScope: 'bad' } as never, models)),
                )
                observe(
                    'badDefaultsSchemaObj',
                    outcome(() => s.mergeModelDefaults({ schema: 'bad' } as never, models)),
                )
                return
            }

            case 'merge-bad-models-and-model-parts': {
                const ok = { states: baseStates, fields: {} }
                observe(
                    'badModelsArray',
                    outcome(() => s.mergeModelDefaults({}, [] as never)),
                )
                observe(
                    'badModelEntry',
                    outcome(() => s.mergeModelDefaults({}, { [h.modelSlug]: 'bad' } as never)),
                )
                observe(
                    'badModelSchema',
                    outcome(() => s.mergeModelDefaults({}, { [h.modelSlug]: { ...ok, schema: 'bad' } } as never)),
                )
                observe(
                    'badModelList',
                    outcome(() => s.mergeModelDefaults({}, { [h.modelSlug]: { ...ok, list: [] } } as never)),
                )
                observe(
                    'badModelAccess',
                    outcome(() => s.mergeModelDefaults({}, { [h.modelSlug]: { ...ok, access: 1 } } as never)),
                )
                observe(
                    'badModelHooks',
                    outcome(() => s.mergeModelDefaults({}, { [h.modelSlug]: { ...ok, hooks: 1 } } as never)),
                )
                observe(
                    'badHooksOp',
                    outcome(() =>
                        s.mergeModelDefaults({}, { [h.modelSlug]: { ...ok, hooks: { create: [] } } } as never),
                    ),
                )
                return
            }

            case 'build-bad-models-shape': {
                observe(
                    'emptyModels',
                    outcome(() => s.buildSchema({})),
                )
                observe(
                    'arrayModels',
                    outcome(() => s.buildSchema([] as never)),
                )
                observe(
                    'nullModels',
                    outcome(() => s.buildSchema(null as never)),
                )
                return
            }

            case 'build-bad-model-names': {
                const ok = { states: baseStates, fields: {} }
                observe(
                    'maxLen39Ok',
                    outcome(() => Object.keys(s.buildSchema({ ['a'.repeat(39)]: ok }))),
                )
                observe(
                    'maxLen40WithTblOk',
                    outcome(() =>
                        Object.keys(s.buildSchema({ ['a'.repeat(40)]: { ...ok, schema: { modelName: 'short_tbl' } } })),
                    ),
                )
                observe(
                    'len41Fail',
                    outcome(() => s.buildSchema({ ['a'.repeat(41)]: { ...ok, schema: { modelName: 'short_tbl' } } })),
                )
                observe(
                    'camelNameFail',
                    outcome(() => s.buildSchema({ badModel: ok })),
                )
                observe(
                    'digitSnakeFail',
                    outcome(() => s.buildSchema({ a_1: ok })),
                )
                observe(
                    'reservedNamespaceFail',
                    outcome(() => s.buildSchema({ to_string: ok })),
                )
                observe(
                    'reservedCreateFail',
                    outcome(() => s.buildSchema({ create: ok })),
                )
                const protoModels = Object.create(null) as Record<string, FeedbackModel>
                Object.defineProperty(protoModels, '__proto__', {
                    value: ok,
                    enumerable: true,
                    configurable: true,
                    writable: true,
                })
                observe(
                    'protoKeyFail',
                    outcome(() => s.buildSchema(protoModels)),
                )
                return
            }

            case 'build-namespace-and-table-collisions': {
                const ok = { states: baseStates, fields: {} }
                observe(
                    'explicitTableCollision',
                    outcome(() =>
                        s.buildSchema({
                            m_one: { ...ok, schema: { modelName: 'DupTbl' } },
                            m_two: { ...ok, schema: { modelName: 'dup_tbl' } },
                        }),
                    ),
                )
                observe(
                    'implicitVsExplicitTableCollision',
                    outcome(() =>
                        s.buildSchema({
                            alpha: ok,
                            beta: { ...ok, schema: { modelName: 'feedback_alpha' } },
                        }),
                    ),
                )
                observe(
                    'reservedTableUser',
                    outcome(() => s.buildSchema({ alpha: { ...ok, schema: { modelName: 'user' } } })),
                )
                observe(
                    'maxTable48Ok',
                    outcome(() =>
                        Object.keys(s.buildSchema({ alpha: { ...ok, schema: { modelName: 't'.repeat(48) } } })),
                    ),
                )
                observe(
                    'table49Fail',
                    outcome(() => s.buildSchema({ alpha: { ...ok, schema: { modelName: 't'.repeat(49) } } })),
                )
                observe(
                    'tableBadCharFail',
                    outcome(() => s.buildSchema({ alpha: { ...ok, schema: { modelName: 'bad-table' } } })),
                )
                return
            }

            case 'build-bad-states': {
                observe(
                    'missingStates',
                    outcome(() => s.buildSchema({ [h.modelSlug]: { states: null as never, fields: {} } })),
                )
                observe(
                    'badStatesTypeArr',
                    outcome(() => s.buildSchema({ [h.modelSlug]: { states: [] as never, fields: {} } })),
                )
                observe(
                    'badStatesNonEmptyArr',
                    outcome(() => s.buildSchema({ [h.modelSlug]: { states: ['x'] as never, fields: {} } })),
                )
                observe(
                    'emptyStates',
                    outcome(() => s.buildSchema({ [h.modelSlug]: { states: {}, fields: {} } })),
                )
                observe(
                    'badStateDef',
                    outcome(() => s.buildSchema({ [h.modelSlug]: { states: { open: 'x' as never }, fields: {} } })),
                )
                observe(
                    'badStateKeyInStates',
                    outcome(() =>
                        s.buildSchema({ [h.modelSlug]: { states: { 'bad key': { default: true } }, fields: {} } }),
                    ),
                )
                observe(
                    'zeroDefault',
                    outcome(() => s.buildSchema({ [h.modelSlug]: { states: { open: {}, closed: {} }, fields: {} } })),
                )
                observe(
                    'twoDefaults',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                states: { open: { default: true }, closed: { default: true } },
                                fields: {},
                            },
                        }),
                    ),
                )
                return
            }

            case 'build-bad-validate-and-base': {
                const ok = { states: baseStates, fields: {} }
                observe(
                    'badModelValidate',
                    outcome(() => s.buildSchema({ [h.modelSlug]: { ...ok, validate: { nope: true } as never } })),
                )
                observe(
                    'validatePrimitiveStr',
                    outcome(() => s.buildSchema({ [h.modelSlug]: { ...ok, validate: 'str' as never } })),
                )
                observe(
                    'validateNull',
                    outcome(() => s.buildSchema({ [h.modelSlug]: { ...ok, validate: null as never } })),
                )
                observe(
                    'validateStdNotObj',
                    outcome(() =>
                        s.buildSchema({ [h.modelSlug]: { ...ok, validate: { '~standard': 'bad' } as never } }),
                    ),
                )
                observe(
                    'validateStdNull',
                    outcome(() =>
                        s.buildSchema({ [h.modelSlug]: { ...ok, validate: { '~standard': null } as never } }),
                    ),
                )
                observe(
                    'validateStdNoVersion',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: { ...ok, validate: { '~standard': { validate: staticRateFn } } as never },
                        }),
                    ),
                )
                observe(
                    'validateStdVersion2',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                ...ok,
                                validate: { '~standard': { version: 2, validate: staticRateFn } } as never,
                            },
                        }),
                    ),
                )
                observe(
                    'validateStdNoValidate',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: { ...ok, validate: { '~standard': { version: 1 } } as never },
                        }),
                    ),
                )
                observe(
                    'validateStdValidateNotFn',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                ...ok,
                                validate: { '~standard': { version: 1, validate: 'nope' } } as never,
                            },
                        }),
                    ),
                )
                observe(
                    'validateFnWithStandardOk',
                    outcome(() =>
                        Object.keys(s.buildSchema({ [h.modelSlug]: { ...ok, validate: staticFnStandardSchema } })),
                    ),
                )
                observe(
                    'unsupportedBaseKey',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: { ...ok, schema: { fields: { unknownBase: { fieldName: 'x' } } as never } },
                        }),
                    ),
                )
                observe(
                    'refsOnStateFail',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                ...ok,
                                schema: { fields: { state: { references: { model: 'user', field: 'id' } } } as never },
                            },
                        }),
                    ),
                )
                observe(
                    'nonObjSchemaFields',
                    outcome(() =>
                        Object.keys(s.buildSchema({ [h.modelSlug]: { ...ok, schema: { fields: [] as never } } })),
                    ),
                )
                observe(
                    'undefinedBaseOverrideOk',
                    outcome(() =>
                        Object.keys(
                            s.buildSchema({ [h.modelSlug]: { ...ok, schema: { fields: { userId: undefined } } } }),
                        ),
                    ),
                )
                observe(
                    'badRefModel',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                ...ok,
                                schema: { fields: { userId: { references: { model: 'account', field: 'id' } } } },
                            },
                        }),
                    ),
                )
                observe(
                    'badRefField',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                ...ok,
                                schema: { fields: { userId: { references: { model: 'user', field: 'email' } } } },
                            },
                        }),
                    ),
                )
                observe(
                    'badRefAction',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                ...ok,
                                schema: {
                                    fields: {
                                        userId: {
                                            references: { model: 'user', field: 'id', onDelete: 'bogus' as never },
                                        },
                                    },
                                },
                            },
                        }),
                    ),
                )
                observe(
                    'badBaseFieldName',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: { ...ok, schema: { fields: { userId: { fieldName: 'bad-col' } } } },
                        }),
                    ),
                )
                return
            }

            case 'build-column-collisions': {
                observe(
                    'snakeCamelFields',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                states: baseStates,
                                fields: { fooBar: { type: 'string' }, foo_bar: { type: 'string' } },
                            },
                        }),
                    ),
                )
                observe(
                    'customFieldNameCollision',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                states: baseStates,
                                fields: {
                                    alphaField: { type: 'string', fieldName: 'shared' },
                                    other: { type: 'string', fieldName: 'shared' },
                                },
                            },
                        }),
                    ),
                )
                observe(
                    'idColCollision',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                states: baseStates,
                                fields: { custom: { type: 'string', fieldName: 'id' } },
                            },
                        }),
                    ),
                )
                observe(
                    'submissionColCollision',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: { states: baseStates, fields: { submission_token: { type: 'string' } } },
                        }),
                    ),
                )
                observe(
                    'baseOverrideCollision',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                states: baseStates,
                                schema: { fields: { userId: { fieldName: 'state' } } },
                                fields: {},
                            },
                        }),
                    ),
                )
                observe(
                    'badFieldKey',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: { states: baseStates, fields: { 'bad-key': { type: 'string' } } },
                        }),
                    ),
                )
                observe(
                    'badFieldCol',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                states: baseStates,
                                fields: { x: { type: 'string', fieldName: 'bad-col' } },
                            },
                        }),
                    ),
                )
                observe(
                    'caseLogicalCollision',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                states: baseStates,
                                fields: {
                                    myKey: { type: 'string', fieldName: 'c_one' },
                                    MYKEY: { type: 'string', fieldName: 'c_two' },
                                },
                            },
                        }),
                    ),
                )
                observe(
                    'reservedPhysicalToString',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                states: baseStates,
                                fields: { x: { type: 'string', fieldName: 'ToString' } },
                            },
                        }),
                    ),
                )
                observe(
                    'reservedPhysicalCtor',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                states: baseStates,
                                fields: { x: { type: 'string', fieldName: 'constructor' } },
                            },
                        }),
                    ),
                )
                observe(
                    'mixedCaseCoreKeyLower',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                states: baseStates,
                                fields: { userid: { type: 'string', fieldName: 'uid_custom' } },
                            },
                        }),
                    ),
                )
                observe(
                    'submissionTokenLogicalCollision',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                states: baseStates,
                                fields: { submissiontoken: { type: 'string', fieldName: 'sub_tok_custom' } },
                            },
                        }),
                    ),
                )
                observe(
                    'submissionTokenNoIdempotencyOk',
                    outcome(() =>
                        Object.keys(
                            s.buildSchema({
                                [h.modelSlug]: {
                                    states: baseStates,
                                    idempotency: false,
                                    fields: { submissiontoken: { type: 'string', fieldName: 'sub_tok_custom' } },
                                },
                            }),
                        ),
                    ),
                )
                return
            }

            case 'build-bad-fields-and-options': {
                const ok = { states: baseStates, fields: {} }
                observe(
                    'nonObjFields',
                    outcome(() => s.buildSchema({ [h.modelSlug]: { states: baseStates, fields: null as never } })),
                )
                observe(
                    'reservedFieldName',
                    outcome(() =>
                        s.buildSchema({ [h.modelSlug]: { states: baseStates, fields: { state: { type: 'string' } } } }),
                    ),
                )
                observe(
                    'badFieldDef',
                    outcome(() =>
                        s.buildSchema({ [h.modelSlug]: { states: baseStates, fields: { x: 'bad' as never } } }),
                    ),
                )
                observe(
                    'bigintRejected',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                states: baseStates,
                                fields: { x: { type: 'number', bigint: true } as never },
                            },
                        }),
                    ),
                )
                observe(
                    'emptyEnumRejected',
                    outcome(() =>
                        s.buildSchema({ [h.modelSlug]: { states: baseStates, fields: { x: { type: [] } } } }),
                    ),
                )
                observe(
                    'emptyEnumElemRejected',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: { states: baseStates, fields: { x: { type: [123 as never] } } },
                        }),
                    ),
                )
                observe(
                    'badTypeRejected',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: { states: baseStates, fields: { x: { type: 'weird' } as never } },
                        }),
                    ),
                )
                observe(
                    'bothValidateAndInput',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                states: baseStates,
                                fields: {
                                    x: {
                                        type: 'string',
                                        validate: makeStandardSchema((v) => ({ value: v })),
                                        validator: { input: makeStandardSchema((v) => ({ value: v })) },
                                    },
                                },
                            },
                        }),
                    ),
                )
                observe(
                    'resolveWithoutInputFalse',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                states: baseStates,
                                fields: { x: { type: 'string', resolve: () => 'v' } },
                            },
                        } as never),
                    ),
                )
                observe(
                    'resolveNotFn',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: {
                                states: baseStates,
                                fields: { x: { type: 'string', input: false, resolve: 'v' as never } },
                            },
                        }),
                    ),
                )
                observe(
                    'managedMissingDefault',
                    outcome(() =>
                        s.buildSchema({
                            [h.modelSlug]: { states: baseStates, fields: { x: { type: 'string', input: false } } },
                        }),
                    ),
                )
                observe(
                    'badIdempotencyObj',
                    outcome(() => s.buildSchema({ [h.modelSlug]: { ...ok, idempotency: 'bad' as never } })),
                )
                observe(
                    'badIdempotencyReplay',
                    outcome(() => s.buildSchema({ [h.modelSlug]: { ...ok, idempotency: { replay: 'bad' as never } } })),
                )
                observe(
                    'badIdempotencyAnon',
                    outcome(() =>
                        s.buildSchema({ [h.modelSlug]: { ...ok, idempotency: { anonymousScope: 123 as never } } }),
                    ),
                )
                observe(
                    'badIdempotencyUnknownKey',
                    outcome(() =>
                        s.buildSchema({ [h.modelSlug]: { ...ok, idempotency: { bogus: staticAccessFn } as never } }),
                    ),
                )
                observe(
                    'badRateLimitScope',
                    outcome(() => s.buildSchema({ [h.modelSlug]: { ...ok, rateLimitScope: 123 as never } })),
                )
                return
            }

            case 'transform-edge-cases': {
                const tables = tryCall(observe, 'jsonPassthroughInputWithoutUser', () =>
                    s.buildSchema({
                        [h.modelSlug]: {
                            states: baseStates,
                            fields: {
                                j: { type: 'json' },
                                jEmptyTx: { type: 'json', transform: {} },
                                sInOnly: { type: 'string', transform: { input: (v: string) => v.toUpperCase() } },
                            },
                        },
                    }),
                )
                if (!tables) return
                const tbl = tables[`feedback_${h.modelSlug}`]!
                observe(
                    'jsonPassthroughInputWithoutUser',
                    tbl.fields.j?.transform?.input ? { present: true } : { returned: { absent: true } },
                )
                observe(
                    'jsonEmptyTransformObjOutputWrapped',
                    await runTransformCheck(tbl.fields.jEmptyTx as never, '{"a":1}', 'output'),
                )
                const emptyRes = await runTransformCheck(tbl.fields.j as never, '', 'output')
                observe('jsonOutputEmptyStringThrows', 'threw' in emptyRes ? { threw: emptyRes.threw } : emptyRes)
                observe('jsonOutputBooleanStringOk', await runTransformCheck(tbl.fields.j as never, 'true', 'output'))
                observe('jsonOutputNumberStringOk', await runTransformCheck(tbl.fields.j as never, '42', 'output'))
                observe('jsonOutputNullStringOk', await runTransformCheck(tbl.fields.j as never, 'null', 'output'))
                observe('jsonOutputStringRootFail', await runTransformCheck(tbl.fields.j as never, '"hi"', 'output'))
                const sIn = tbl.fields.sInOnly?.transform?.input
                observe('scalarTransformInputOnly', {
                    returned: {
                        inRes: sIn ? await sIn('x') : undefined,
                        outAbsent: tbl.fields.sInOnly?.transform?.output === undefined,
                    },
                })
                return
            }
        }
    },
    check: traceCheck('schema/defaults-validation-and-plugin-tables'),
    calibrations: [
        {
            law: 'schema/defaults-validation-and-plugin-tables',
            name: 'corrupted table keys must fail defaults and tables law',
            history: { constructed: 'valid-minimal' },
            corrupt: (trace) => replaceAt(trace, 'mergedModelKeys', () => ({ returned: ['wrong_model'] })),
        },
        {
            law: 'schema/defaults-validation-and-plugin-tables',
            name: 'accepting bare JSON string output must fail defaults and tables law',
            history: { constructed: 'transform-edge-cases' },
            corrupt: (trace) => replaceAt(trace, 'jsonOutputStringRootFail', () => ({ returned: 'hi' })),
        },
    ],
})

// =============================================================================
// Property 2: schema/normalization-storage-and-size
// =============================================================================

type NormStorageScenario =
    | 'object-kinds'
    | 'normalize-dates-and-scalars'
    | 'normalize-json-valid-boundaries'
    | 'normalize-json-depth-and-budget'
    | 'normalize-json-exotic-rejections'
    | 'storage-compatibility-matrix'
    | 'check-size-utf8-and-errors'

interface NormStorageHistory {
    readonly kind: 'norm-storage'
    readonly scenario: NormStorageScenario
    readonly textValue: string
    readonly numValue: number
    readonly boolValue: boolean
    readonly maxBytes: number
}

const NORM_STORAGE_SCENARIOS: readonly NormStorageScenario[] = [
    'object-kinds',
    'normalize-dates-and-scalars',
    'normalize-json-valid-boundaries',
    'normalize-json-depth-and-budget',
    'normalize-json-exotic-rejections',
    'storage-compatibility-matrix',
    'check-size-utf8-and-errors',
]

function makeNormStorageScenarioEntry(
    name: string,
    scenario: NormStorageScenario,
    overrides: Partial<Omit<NormStorageHistory, 'kind' | 'scenario'>> = {},
) {
    return {
        name,
        enters: [scenario] as readonly NormStorageScenario[],
        build: (base: NormStorageHistory): NormStorageHistory => ({
            ...base,
            scenario,
            ...overrides,
        }),
    }
}

function buildDeepArray(depth: number): unknown {
    let cur: unknown = 1
    for (let i = 0; i < depth; i++) cur = [cur]
    return cur
}

function buildDeepObject(depth: number): unknown {
    let cur: unknown = 1
    for (let i = 0; i < depth; i++) cur = { n: cur }
    return cur
}

function buildBudgetObject(totalKeys: number, includeUndefinedTail: boolean): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (let i = 0; i < totalKeys; i++) {
        out[`k${i}`] = includeUndefinedTail && i === totalKeys - 1 ? undefined : 1
    }
    return out
}

function modelNormStorage(h: NormStorageHistory): Entry[] {
    switch (h.scenario) {
        case 'object-kinds':
            return [
                ['plain', { returned: true }],
                ['nullProto', { returned: true }],
                ['nullVal', { returned: false }],
                ['undefinedVal', { returned: false }],
                ['stringVal', { returned: false }],
                ['numberVal', { returned: false }],
                ['arrayVal', { returned: false }],
                ['dateVal', { returned: false }],
                ['fnVal', { returned: false }],
                ['customClassVal', { returned: false }],
                ['mapVal', { returned: false }],
                ['regexpVal', { returned: false }],
            ]

        case 'normalize-dates-and-scalars':
            return [
                ['dateIso', { returned: { dateIso: '2026-02-03T04:05:06.000Z' } }],
                ['dateBadStr', { returned: { dateInvalid: true } }],
                ['dateLive', { returned: { dateIso: '2026-01-01T00:00:00.000Z' } }],
                ['scalarStr', { returned: h.textValue }],
                ['jsonNull', { returned: null }],
                ['jsonUndefined', { returned: undefined }],
                ['jsonSkippedWithTransformInput', { returned: 'raw-custom' }],
                [
                    'jsonBadNonContainer',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
            ]

        case 'normalize-json-valid-boundaries':
            return [
                ['nullProtoObj', { returned: { a: h.numValue } }],
                ['stripUndefinedKeys', { returned: { a: 1 } }],
                ['negZeroNormalized', { returned: { z: 0 } }],
                [
                    'fullTreeAndDag',
                    {
                        returned: {
                            arr: [1, 'x', { k: true }],
                            b: true,
                            dagArr: [[2], [2]],
                            dagObj: [{ k: 1 }, { k: 1 }],
                            n: 42,
                            nil: null,
                            s: 'str',
                        },
                    },
                ],
                ['depth20ArrayOk', { returned: true }],
                ['depth20ObjOk', { returned: true }],
            ]

        case 'normalize-json-depth-and-budget':
            return [
                [
                    'depth21ArrayFail',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                [
                    'depth21ObjFail',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                ['budget9999Ok', { returned: true }],
                ['budget10000ExactLeafOk', { returned: 9999 }],
                ['budget10000WithUndefOk', { returned: 9998 }],
                [
                    'budget10001WithUndefFail',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                [
                    'budget10001ArrayFail',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
            ]

        case 'normalize-json-exotic-rejections':
            return [
                [
                    'arrWithUndef',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                ['arrSparse', failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type')],
                [
                    'arrHoleWithExtra',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                ['proxyGhost', failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type')],
                [
                    'arrNonEnumerable',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                [
                    'arrExtraProp',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                ['arrGetter', failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type')],
                [
                    'objSymbolKey',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                [
                    'objNonEnumerable',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                ['objGetter', failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type')],
                [
                    'objProtoProp',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                [
                    'objConstructorProp',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                [
                    'objPrototypeProp',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                ['cycleObj', failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type')],
                ['cycleArr', failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type')],
                ['nanVal', failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type')],
                ['infVal', failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type')],
                [
                    'dateInsideJson',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                [
                    'classInsideJson',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
            ]

        case 'storage-compatibility-matrix':
            return [
                ['optNullOk', { returned: true }],
                ['optUndefOk', { returned: true }],
                ['reqNullFail', { returned: false }],
                ['reqUndefFail', { returned: false }],
                ['enumMatch', { returned: true }],
                ['enumMiss', { returned: false }],
                ['enumNum', { returned: false }],
                ['strOk', { returned: true }],
                ['strBad', { returned: false }],
                ['numOk', { returned: true }],
                ['numNaN', { returned: false }],
                ['numInf', { returned: false }],
                ['numStr', { returned: false }],
                ['boolOk', { returned: true }],
                ['boolStr', { returned: false }],
                ['dateOk', { returned: true }],
                ['dateInvalid', { returned: false }],
                ['dateStr', { returned: false }],
                ['strArrOk', { returned: true }],
                ['strArrMixed', { returned: false }],
                ['strArrNotArr', { returned: false }],
                ['numArrOk', { returned: true }],
                ['numArrNaN', { returned: false }],
                ['numArrNotArr', { returned: false }],
                ['jsonObjOk', { returned: true }],
                ['jsonArrOk', { returned: true }],
                ['jsonBareStrFail', { returned: false }],
                ['jsonCycleFail', { returned: false }],
                ['unknownTypeFail', { returned: false }],
            ]

        case 'check-size-utf8-and-errors': {
            const payload = { s: h.textValue }
            const bytes = new TextEncoder().encode(JSON.stringify(payload)).length
            return [
                [
                    'exactPayload',
                    bytes <= h.maxBytes
                        ? { returned: undefined }
                        : failOutcomeRef('SIZE', 'Feedback submission is not serializable or exceeds the size limit'),
                ],
                ['exactBoundaryOk', { returned: undefined }],
                [
                    'exactBoundaryPlus1Fail',
                    failOutcomeRef('SIZE', 'Feedback submission is not serializable or exceeds the size limit'),
                ],
                [
                    'utf8MultiByteBoundaryFail',
                    failOutcomeRef('SIZE', 'Feedback submission is not serializable or exceeds the size limit'),
                ],
                [
                    'bigintFail',
                    failOutcomeRef('SIZE', 'Feedback submission is not serializable or exceeds the size limit'),
                ],
                [
                    'circularFail',
                    failOutcomeRef('SIZE', 'Feedback submission is not serializable or exceeds the size limit'),
                ],
            ]
        }

        default:
            throw new Error(`Unhandled scenario: ${String(h.scenario)}`)
    }
}

oracleProperty({
    id: 'schema/normalization-storage-and-size',
    owns: ['packages/better-feedback/src/schema.ts'],
    work: { ratio: 1.05 },
    law: {
        statement:
            'For every value passed to `object`, `normalizeFieldValue`, `storageValue`, or `checkSize`, plain and null-prototype containers are distinguished from exotic objects, valid ISO date strings are converted, JSON containers are canonicalized within depth 20 and 10,000 nodes, native storage compatibility is enforced per field type, and UTF-8 byte bounds enforce `400 FEEDBACK_SIZE`.',
        authority: 'test/integration/edge-cases.test.ts and schema input boundary invariants',
        limits: 'Size checking delegates serialization to `JSON.stringify` under UTF-8 byte counting.',
    },
    histories: {
        arbitrary: fc.record<NormStorageHistory>({
            kind: fc.constant('norm-storage'),
            scenario: fc.constantFrom(...NORM_STORAGE_SCENARIOS),
            textValue: fc.constantFrom('a', 'hello', 'あいう', 'x'.repeat(16)),
            numValue: fc.constantFrom(0, 1, -42, 3.5),
            boolValue: fc.boolean(),
            maxBytes: fc.constantFrom(8, 12, 24),
        }),
        states: NORM_STORAGE_SCENARIOS,
        fixedSeeds: SEEDS,
        runs: 40,
        constructed: [
            makeNormStorageScenarioEntry('object-kinds', 'object-kinds'),
            makeNormStorageScenarioEntry('normalize-dates-and-scalars', 'normalize-dates-and-scalars'),
            makeNormStorageScenarioEntry('normalize-json-valid-boundaries', 'normalize-json-valid-boundaries'),
            makeNormStorageScenarioEntry('normalize-json-depth-and-budget', 'normalize-json-depth-and-budget'),
            makeNormStorageScenarioEntry('normalize-json-exotic-rejections', 'normalize-json-exotic-rejections'),
            makeNormStorageScenarioEntry('storage-compatibility-matrix', 'storage-compatibility-matrix'),
            makeNormStorageScenarioEntry('check-size-utf8-and-errors', 'check-size-utf8-and-errors'),
        ],
    },
    reached: (h) => [h.scenario],
    model: modelNormStorage,
    driver: async (h, observe) => {
        const s = await loadSchemaModule(observe)
        if (!s) return

        switch (h.scenario) {
            case 'object-kinds': {
                observe(
                    'plain',
                    outcome(() => s.object({ a: 1 })),
                )
                observe(
                    'nullProto',
                    outcome(() => s.object(Object.create(null))),
                )
                observe(
                    'nullVal',
                    outcome(() => s.object(null)),
                )
                observe(
                    'undefinedVal',
                    outcome(() => s.object(undefined)),
                )
                observe(
                    'stringVal',
                    outcome(() => s.object('hi')),
                )
                observe(
                    'numberVal',
                    outcome(() => s.object(1)),
                )
                observe(
                    'arrayVal',
                    outcome(() => s.object([])),
                )
                observe(
                    'dateVal',
                    outcome(() => s.object(new Date(0))),
                )
                observe(
                    'fnVal',
                    outcome(() => s.object(() => {})),
                )
                observe(
                    'customClassVal',
                    outcome(() => s.object(new CustomClass())),
                )
                observe(
                    'mapVal',
                    outcome(() => s.object(new Map())),
                )
                observe(
                    'regexpVal',
                    outcome(() => s.object(/a/u)),
                )
                return
            }

            case 'normalize-dates-and-scalars': {
                observe(
                    'dateIso',
                    outcome(() => s.normalizeFieldValue({ type: 'date' }, '2026-02-03T04:05:06.000Z')),
                )
                observe(
                    'dateBadStr',
                    outcome(() => s.normalizeFieldValue({ type: 'date' }, 'not-a-date')),
                )
                observe(
                    'dateLive',
                    outcome(() => s.normalizeFieldValue({ type: 'date' }, new Date('2026-01-01T00:00:00.000Z'))),
                )
                observe(
                    'scalarStr',
                    outcome(() => s.normalizeFieldValue({ type: 'string' }, h.textValue)),
                )
                observe(
                    'jsonNull',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, null)),
                )
                observe(
                    'jsonUndefined',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, undefined)),
                )
                observe(
                    'jsonSkippedWithTransformInput',
                    outcome(() =>
                        s.normalizeFieldValue({ type: 'json', transform: { input: (v: unknown) => v } }, 'raw-custom'),
                    ),
                )
                observe(
                    'jsonBadNonContainer',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, 'not-json-container')),
                )
                return
            }

            case 'normalize-json-valid-boundaries': {
                const np = Object.create(null) as Record<string, unknown>
                np.a = h.numValue
                observe(
                    'nullProtoObj',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, np)),
                )
                observe(
                    'stripUndefinedKeys',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, { a: 1, b: undefined })),
                )
                observe(
                    'negZeroNormalized',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, { z: -0 })),
                )
                const sharedObj = { k: 1 }
                const sharedArr = [2]
                observe(
                    'fullTreeAndDag',
                    outcome(() =>
                        s.normalizeFieldValue(
                            { type: 'json' },
                            {
                                s: 'str',
                                n: 42,
                                b: true,
                                nil: null,
                                arr: [1, 'x', { k: true }],
                                dagObj: [sharedObj, sharedObj],
                                dagArr: [sharedArr, sharedArr],
                            },
                        ),
                    ),
                )
                observe(
                    'depth20ArrayOk',
                    outcome(() => typeof s.normalizeFieldValue({ type: 'json' }, buildDeepArray(20)) !== 'undefined'),
                )
                observe(
                    'depth20ObjOk',
                    outcome(() => typeof s.normalizeFieldValue({ type: 'json' }, buildDeepObject(20)) !== 'undefined'),
                )
                return
            }

            case 'normalize-json-depth-and-budget': {
                observe(
                    'depth21ArrayFail',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, buildDeepArray(21))),
                )
                observe(
                    'depth21ObjFail',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, buildDeepObject(21))),
                )
                observe(
                    'budget9999Ok',
                    outcome(
                        () =>
                            typeof s.normalizeFieldValue({ type: 'json' }, buildBudgetObject(9998, false)) === 'object',
                    ),
                )
                observe(
                    'budget10000ExactLeafOk',
                    outcome(() => {
                        const res = s.normalizeFieldValue({ type: 'json' }, buildBudgetObject(9999, false)) as Record<
                            string,
                            unknown
                        >
                        return Object.keys(res).length
                    }),
                )
                observe(
                    'budget10000WithUndefOk',
                    outcome(() => {
                        const res = s.normalizeFieldValue({ type: 'json' }, buildBudgetObject(9999, true)) as Record<
                            string,
                            unknown
                        >
                        return Object.keys(res).length
                    }),
                )
                observe(
                    'budget10001WithUndefFail',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, buildBudgetObject(10_000, true))),
                )
                observe(
                    'budget10001ArrayFail',
                    outcome(() =>
                        s.normalizeFieldValue(
                            { type: 'json' },
                            Array.from({ length: 10_000 }, () => 1),
                        ),
                    ),
                )
                return
            }

            case 'normalize-json-exotic-rejections': {
                observe(
                    'arrWithUndef',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, [1, undefined])),
                )
                const sparse: unknown[] = []
                sparse[2] = 'hi'
                observe(
                    'arrSparse',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, sparse)),
                )
                const holeWithExtra: unknown[] = []
                holeWithExtra.length = 1
                Object.defineProperty(holeWithExtra, 'extra', { value: 1, enumerable: true })
                observe(
                    'arrHoleWithExtra',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, holeWithExtra)),
                )
                const proxyGhost = new Proxy(
                    {},
                    {
                        ownKeys: () => ['ghost'],
                        getOwnPropertyDescriptor: () => undefined,
                    },
                )
                observe(
                    'proxyGhost',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, proxyGhost)),
                )
                const nonEnumArr: unknown[] = []
                Object.defineProperty(nonEnumArr, 0, { value: 1, enumerable: false })
                observe(
                    'arrNonEnumerable',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, nonEnumArr)),
                )
                const extraArr: unknown[] = [1]
                Object.defineProperty(extraArr, 'extra', { value: 2, enumerable: true })
                observe(
                    'arrExtraProp',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, extraArr)),
                )
                const getterArr: unknown[] = [1]
                Object.defineProperty(getterArr, 1, { get: () => 2, enumerable: true })
                observe(
                    'arrGetter',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, getterArr)),
                )
                observe(
                    'objSymbolKey',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, { [Symbol('k')]: 1 })),
                )
                const nonEnumObj: Record<string, unknown> = {}
                Object.defineProperty(nonEnumObj, 'h', { value: 1, enumerable: false })
                observe(
                    'objNonEnumerable',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, nonEnumObj)),
                )
                const getterObj: Record<string, unknown> = {}
                Object.defineProperty(getterObj, 'a', { get: () => 1, enumerable: true })
                observe(
                    'objGetter',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, getterObj)),
                )
                const protoProp = Object.create(null) as Record<string, unknown>
                Object.defineProperty(protoProp, '__proto__', { value: 1, enumerable: true })
                observe(
                    'objProtoProp',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, protoProp)),
                )
                const ctorProp: Record<string, unknown> = {}
                Object.defineProperty(ctorProp, 'constructor', { value: 1, enumerable: true })
                observe(
                    'objConstructorProp',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, ctorProp)),
                )
                const prototypeProp: Record<string, unknown> = {}
                Object.defineProperty(prototypeProp, 'prototype', { value: 1, enumerable: true })
                observe(
                    'objPrototypeProp',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, prototypeProp)),
                )
                const cycleObj: Record<string, unknown> = {}
                cycleObj.self = cycleObj
                observe(
                    'cycleObj',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, cycleObj)),
                )
                const cycleArr: unknown[] = []
                cycleArr.push(cycleArr)
                observe(
                    'cycleArr',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, cycleArr)),
                )
                observe(
                    'nanVal',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, { n: Number.NaN })),
                )
                observe(
                    'infVal',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, { n: Number.POSITIVE_INFINITY })),
                )
                observe(
                    'dateInsideJson',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, { d: new Date(0) })),
                )
                observe(
                    'classInsideJson',
                    outcome(() => s.normalizeFieldValue({ type: 'json' }, { c: new CustomClass() })),
                )
                return
            }

            case 'storage-compatibility-matrix': {
                const cycleObj: Record<string, unknown> = {}
                cycleObj.self = cycleObj
                observe(
                    'optNullOk',
                    outcome(() => s.storageValue({ type: 'string', required: false }, null)),
                )
                observe(
                    'optUndefOk',
                    outcome(() => s.storageValue({ type: 'string', required: false }, undefined)),
                )
                observe(
                    'reqNullFail',
                    outcome(() => s.storageValue({ type: 'string' }, null)),
                )
                observe(
                    'reqUndefFail',
                    outcome(() => s.storageValue({ type: 'string', required: true }, undefined)),
                )
                observe(
                    'enumMatch',
                    outcome(() => s.storageValue({ type: ['a', 'b'] }, 'a')),
                )
                observe(
                    'enumMiss',
                    outcome(() => s.storageValue({ type: ['a', 'b'] }, 'c')),
                )
                observe(
                    'enumNum',
                    outcome(() => s.storageValue({ type: ['1', '2'] }, 1)),
                )
                observe(
                    'strOk',
                    outcome(() => s.storageValue({ type: 'string' }, h.textValue)),
                )
                observe(
                    'strBad',
                    outcome(() => s.storageValue({ type: 'string' }, 1)),
                )
                observe(
                    'numOk',
                    outcome(() => s.storageValue({ type: 'number' }, h.numValue)),
                )
                observe(
                    'numNaN',
                    outcome(() => s.storageValue({ type: 'number' }, Number.NaN)),
                )
                observe(
                    'numInf',
                    outcome(() => s.storageValue({ type: 'number' }, Number.NEGATIVE_INFINITY)),
                )
                observe(
                    'numStr',
                    outcome(() => s.storageValue({ type: 'number' }, '1')),
                )
                observe(
                    'boolOk',
                    outcome(() => s.storageValue({ type: 'boolean' }, h.boolValue)),
                )
                observe(
                    'boolStr',
                    outcome(() => s.storageValue({ type: 'boolean' }, 'true')),
                )
                observe(
                    'dateOk',
                    outcome(() => s.storageValue({ type: 'date' }, new Date(0))),
                )
                observe(
                    'dateInvalid',
                    outcome(() => s.storageValue({ type: 'date' }, new Date('bad'))),
                )
                observe(
                    'dateStr',
                    outcome(() => s.storageValue({ type: 'date' }, '2026-01-01T00:00:00.000Z')),
                )
                observe(
                    'strArrOk',
                    outcome(() => s.storageValue({ type: 'string[]' }, ['a', 'b'])),
                )
                observe(
                    'strArrMixed',
                    outcome(() => s.storageValue({ type: 'string[]' }, ['a', 1])),
                )
                observe(
                    'strArrNotArr',
                    outcome(() => s.storageValue({ type: 'string[]' }, 'a')),
                )
                observe(
                    'numArrOk',
                    outcome(() => s.storageValue({ type: 'number[]' }, [1, 2.5])),
                )
                observe(
                    'numArrNaN',
                    outcome(() => s.storageValue({ type: 'number[]' }, [1, Number.NaN])),
                )
                observe(
                    'numArrNotArr',
                    outcome(() => s.storageValue({ type: 'number[]' }, 1)),
                )
                observe(
                    'jsonObjOk',
                    outcome(() => s.storageValue({ type: 'json' }, { a: [1, 'b'] })),
                )
                observe(
                    'jsonArrOk',
                    outcome(() => s.storageValue({ type: 'json' }, [1, { a: true }])),
                )
                observe(
                    'jsonBareStrFail',
                    outcome(() => s.storageValue({ type: 'json' }, 'hi')),
                )
                observe(
                    'jsonCycleFail',
                    outcome(() => s.storageValue({ type: 'json' }, cycleObj)),
                )
                observe(
                    'unknownTypeFail',
                    outcome(() => s.storageValue({ type: 'other' as never }, 'x')),
                )
                return
            }

            case 'check-size-utf8-and-errors': {
                const cyc: Record<string, unknown> = {}
                cyc.self = cyc
                observe(
                    'exactPayload',
                    outcome(() => s.checkSize({ s: h.textValue }, h.maxBytes)),
                )
                observe(
                    'exactBoundaryOk',
                    outcome(() => s.checkSize({ s: 'ab' }, 10)),
                )
                observe(
                    'exactBoundaryPlus1Fail',
                    outcome(() => s.checkSize({ s: 'abc' }, 10)),
                )
                observe(
                    'utf8MultiByteBoundaryFail',
                    outcome(() => s.checkSize({ s: 'あ' }, 10)),
                )
                observe(
                    'bigintFail',
                    outcome(() => s.checkSize({ n: 1n }, 100)),
                )
                observe(
                    'circularFail',
                    outcome(() => s.checkSize(cyc, 100)),
                )
                return
            }
        }
    },
    check: traceCheck('schema/normalization-storage-and-size'),
    calibrations: [
        {
            law: 'schema/normalization-storage-and-size',
            name: 'depth 21 JSON accepted must fail normalization law',
            history: { constructed: 'normalize-json-depth-and-budget' },
            corrupt: (trace) => replaceAt(trace, 'depth21ArrayFail', () => ({ returned: [] })),
        },
        {
            law: 'schema/normalization-storage-and-size',
            name: 'UTF-16 length check ignoring multi-byte size must fail size law',
            history: { constructed: 'check-size-utf8-and-errors' },
            corrupt: (trace) => replaceAt(trace, 'utf8MultiByteBoundaryFail', () => ({ returned: undefined })),
        },
    ],
})

// =============================================================================
// Property 3: schema/prepare-omitted-and-present
// =============================================================================

type PreparePresentScenario =
    | 'create-defaults-validators-and-size'
    | 'create-managed-and-resolve'
    | 'create-replay-and-omitted-validation'
    | 'update-on-update-and-partial'
    | 'prepare-rejections'
    | 'validate-omitted-edge-cases'
    | 'present-outputs-and-errors'

interface PreparePresentHistory {
    readonly kind: 'prepare-present'
    readonly scenario: PreparePresentScenario
    readonly managed: boolean
    readonly replay: boolean
    readonly trimInput: string
}

const PREPARE_PRESENT_SCENARIOS: readonly PreparePresentScenario[] = [
    'create-defaults-validators-and-size',
    'create-managed-and-resolve',
    'create-replay-and-omitted-validation',
    'update-on-update-and-partial',
    'prepare-rejections',
    'validate-omitted-edge-cases',
    'present-outputs-and-errors',
]

function makePreparePresentScenarioEntry(
    name: string,
    scenario: PreparePresentScenario,
    overrides: Partial<Omit<PreparePresentHistory, 'kind' | 'scenario'>> = {},
) {
    return {
        name,
        enters: [scenario] as readonly PreparePresentScenario[],
        build: (base: PreparePresentHistory): PreparePresentHistory => ({
            ...base,
            scenario,
            ...overrides,
        }),
    }
}

function modelPreparePresent(h: PreparePresentHistory): Entry[] {
    switch (h.scenario) {
        case 'create-defaults-validators-and-size':
            return [
                [
                    'prepareOk',
                    {
                        returned: {
                            title: h.trimInput.trim(),
                            staticDef: 'd',
                            fnDef: 'fn_d',
                            optNull: null,
                            customPre: { custom: 7 },
                            whenIso: { dateIso: '2026-03-04T00:00:00.000Z' },
                        },
                    },
                ],
                ['fnCalls', { returned: { defCalls: 1, optNullValCalls: 0 } }],
                ['defaultsKeys', { returned: ['staticDef', 'fnDef'] }],
                [
                    'postTransformSizeExceeded',
                    failOutcomeRef('SIZE', 'Feedback submission is not serializable or exceeds the size limit'),
                ],
                [
                    'reqDefNullFillsDefault',
                    {
                        returned: {
                            title: 'a',
                            staticDef: 'd',
                            fnDef: 'fn_d',
                            optNull: 'opt_d',
                            customPre: 'ok',
                            whenIso: null,
                        },
                    },
                ],
            ]

        case 'create-managed-and-resolve':
            return [
                ['unmanagedRejectsHidden', failOutcomeRef('FIELDS', 'Unknown or managed feedback field')],
                ['managedAllowsHiddenAndSkipsOmittedResolve', { returned: { hidden: 'ok', visible: 'v' } }],
                [
                    'managedUsesExplicitResolveIfGiven',
                    { returned: { hidden: 'ok', resolvedCol: 'explicit', visible: 'v' } },
                ],
                ['resolveCalls', { returned: 0 }],
            ]

        case 'create-replay-and-omitted-validation':
            return [
                ['replayResult', { returned: { title: h.trimInput.trim() } }],
                ['replayOmittedOptResult', { returned: { title: h.trimInput.trim(), reqValidatorDef: 'from_val' } }],
                ['replayTracker', { returned: { keys: ['fnDef'], deferredValidationKeys: ['reqValidatorDef'] } }],
                ['replayNoDeferredList', { returned: { ok: true, deferredCount: 0 } }],
                [
                    'replayMissingRequiredNoDefault',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
            ]

        case 'update-on-update-and-partial':
            return [
                [
                    'partialUpdate',
                    { returned: { title: h.trimInput.trim(), touchedAt: { dateIso: '2026-04-01T00:00:00.000Z' } } },
                ],
                [
                    'explicitOnUpdateSkipped',
                    { returned: { touchedAt: { dateIso: '2026-05-01T00:00:00.000Z' }, onUpdateCalls: 1 } },
                ],
            ]

        case 'prepare-rejections':
            return [
                ['nonObjectInput', failOutcomeRef('FIELDS', 'Expected feedback fields')],
                ['symbolKeyInput', failOutcomeRef('FIELDS', 'Expected feedback fields')],
                [
                    'preSizeExceeded',
                    failOutcomeRef('SIZE', 'Feedback submission is not serializable or exceeds the size limit'),
                ],
                ['preSizeSkippedValidatorCalls', { returned: 0 }],
                ['unknownKey', failOutcomeRef('FIELDS', 'Unknown or managed feedback field')],
                ['validationIssues', failOutcomeRef('VALIDATION', 'Feedback field validation failed')],
                ['validationThrows', failOutcomeRef('VALIDATION', 'Feedback field validation failed')],
                [
                    'generatedUndefinedDef',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                [
                    'generatedUndefinedOnUpdate',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                [
                    'reqNullWithTransformInputFail',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                [
                    'badStorageTypeAfterValid',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
            ]

        case 'validate-omitted-edge-cases':
            return [
                ['omittedOk', { returned: undefined }],
                ['omittedIssuesFail', failOutcomeRef('VALIDATION', 'Feedback field validation failed')],
                ['omittedThrowsFail', failOutcomeRef('VALIDATION', 'Feedback field validation failed')],
                [
                    'omittedBadStorageFail',
                    failOutcomeRef('FIELDS', 'Feedback value is incompatible with its native storage type'),
                ],
                ['omittedCustomTransformSkipped', { returned: undefined }],
            ]

        case 'present-outputs-and-errors':
            return [
                [
                    'presentOk',
                    {
                        returned: {
                            id: 'r1',
                            userId: 'u1',
                            state: 'open',
                            revision: 2,
                            createdAt: { dateIso: '2026-01-01T00:00:00.000Z' },
                            updatedAt: { dateIso: '2026-01-02T00:00:00.000Z' },
                            title: 'T:hello',
                            plain: 5,
                        },
                    },
                ],
                ['presentIssuesFail', failOutcomeRef('OUTPUT', 'Stored feedback field failed output validation', 500)],
                ['presentThrowsFail', failOutcomeRef('OUTPUT', 'Stored feedback field failed output validation', 500)],
            ]

        default:
            throw new Error(`Unhandled scenario: ${String(h.scenario)}`)
    }
}

oracleProperty({
    id: 'schema/prepare-omitted-and-present',
    owns: ['packages/better-feedback/src/schema.ts'],
    work: { ratio: 1.05 },
    law: {
        statement:
            'For every create/update payload, omitted replay key set, or stored record, `prepare` enforces input structure/sizes, managed visibility, single-shot `defaultValue`/`onUpdate` factories, deferred replay validators, Standard Schema checks, and native storage compatibility, `validateOmittedFields` checks deferred defaulted fields, and `present` exposes core and visible fields while failing closed with `500 FEEDBACK_OUTPUT` on output validation errors.',
        authority: 'test/integration/feedback.test.ts and repository schema validation guarantees',
        limits: 'Idempotency conflict resolution over deferred omitted fields is exercised in `service-transitions`.',
    },
    histories: {
        arbitrary: fc.record<PreparePresentHistory>({
            kind: fc.constant('prepare-present'),
            scenario: fc.constantFrom(...PREPARE_PRESENT_SCENARIOS),
            managed: fc.boolean(),
            replay: fc.boolean(),
            trimInput: fc.constantFrom('  alpha  ', 'beta ', ' gamma'),
        }),
        states: PREPARE_PRESENT_SCENARIOS,
        fixedSeeds: SEEDS,
        runs: 40,
        constructed: [
            makePreparePresentScenarioEntry(
                'create-defaults-validators-and-size',
                'create-defaults-validators-and-size',
            ),
            makePreparePresentScenarioEntry('create-managed-and-resolve', 'create-managed-and-resolve'),
            makePreparePresentScenarioEntry(
                'create-replay-and-omitted-validation',
                'create-replay-and-omitted-validation',
            ),
            makePreparePresentScenarioEntry('update-on-update-and-partial', 'update-on-update-and-partial'),
            makePreparePresentScenarioEntry('prepare-rejections', 'prepare-rejections'),
            makePreparePresentScenarioEntry('validate-omitted-edge-cases', 'validate-omitted-edge-cases'),
            makePreparePresentScenarioEntry('present-outputs-and-errors', 'present-outputs-and-errors'),
        ],
    },
    reached: (h) => [h.scenario],
    model: modelPreparePresent,
    driver: async (h, observe) => {
        const s = await loadSchemaModule(observe)
        if (!s) return

        switch (h.scenario) {
            case 'create-defaults-validators-and-size': {
                let defCalls = 0
                let optNullValCalls = 0
                const fields: FeedbackFields = {
                    title: {
                        type: 'string',
                        validate: makeStandardSchema((v) =>
                            typeof v === 'string' ? { value: v.trim() } : { issues: [{ message: 'str' }] },
                        ),
                    },
                    staticDef: { type: 'string', defaultValue: 'd' },
                    fnDef: {
                        type: 'string',
                        defaultValue: () => {
                            defCalls++
                            return 'fn_d'
                        },
                        validator: { input: makeStandardSchema(() => 'throw') },
                    },
                    optNull: {
                        type: 'string',
                        required: false,
                        defaultValue: 'opt_d',
                        validator: {
                            input: makeStandardSchema((v) => {
                                optNullValCalls++
                                return { value: v }
                            }),
                        },
                    },
                    customPre: {
                        type: 'string',
                        transform: { input: (v: unknown) => JSON.stringify(v) },
                    },
                    whenIso: { type: 'date', required: false },
                }
                const tracker = { keys: [] as string[], replay: false, deferredValidationKeys: [] as string[] }
                observe(
                    'prepareOk',
                    await settled(() =>
                        s.prepare(
                            fields,
                            {
                                title: h.trimInput,
                                optNull: null,
                                customPre: { custom: 7 },
                                whenIso: '2026-03-04T00:00:00.000Z',
                            },
                            'create',
                            false,
                            4096,
                            tracker,
                        ),
                    ),
                )
                observe('fnCalls', { returned: { defCalls, optNullValCalls } })
                observe('defaultsKeys', { returned: tracker.keys })
                observe(
                    'postTransformSizeExceeded',
                    await settled(() =>
                        s.prepare(
                            { title: { type: 'string' }, big: { type: 'string', defaultValue: 'z'.repeat(80) } },
                            { title: 'a' },
                            'create',
                            false,
                            24,
                        ),
                    ),
                )
                observe(
                    'reqDefNullFillsDefault',
                    await settled(() =>
                        s.prepare(
                            fields,
                            { title: 'a', staticDef: null, fnDef: null, customPre: 'ok', whenIso: null },
                            'create',
                            false,
                            4096,
                        ),
                    ),
                )
                return
            }

            case 'create-managed-and-resolve': {
                let resolveCalls = 0
                const fields: FeedbackFields = {
                    hidden: { type: 'string', input: false },
                    resolvedCol: {
                        type: 'string',
                        input: false,
                        resolve: () => {
                            resolveCalls++
                            return 'from_resolve'
                        },
                    },
                    visible: { type: 'string' },
                }
                observe(
                    'unmanagedRejectsHidden',
                    await settled(() => s.prepare(fields, { hidden: 'ok', visible: 'v' }, 'create', false, 4096)),
                )
                observe(
                    'managedAllowsHiddenAndSkipsOmittedResolve',
                    await settled(() => s.prepare(fields, { hidden: 'ok', visible: 'v' }, 'create', true, 4096)),
                )
                observe(
                    'managedUsesExplicitResolveIfGiven',
                    await settled(() =>
                        s.prepare(
                            fields,
                            { hidden: 'ok', resolvedCol: 'explicit', visible: 'v' },
                            'create',
                            true,
                            4096,
                        ),
                    ),
                )
                observe('resolveCalls', { returned: resolveCalls })
                return
            }

            case 'create-replay-and-omitted-validation': {
                const fields: FeedbackFields = {
                    title: {
                        type: 'string',
                        validate: makeStandardSchema((v) =>
                            typeof v === 'string' ? { value: v.trim() } : { issues: [{ message: 'req' }] },
                        ),
                    },
                    fnDef: {
                        type: 'string',
                        defaultValue: () => {
                            throw new Error('must not run during replay')
                        },
                    },
                    reqValidatorDef: {
                        type: 'string',
                        validator: {
                            input: makeStandardSchema(() => ({ value: 'from_val' })),
                        },
                    },
                    optVal: {
                        type: 'string',
                        required: false,
                        validator: { input: makeStandardSchema(() => ({ value: 'never' })) },
                    },
                }
                const tracker = { keys: [] as string[], replay: true, deferredValidationKeys: [] as string[] }
                observe(
                    'replayResult',
                    await settled(() => s.prepare(fields, { title: h.trimInput }, 'create', false, 4096, tracker)),
                )
                observe(
                    'replayOmittedOptResult',
                    await settled(() =>
                        s.prepare(fields, { title: h.trimInput }, 'create', false, 4096, { keys: [], replay: true }),
                    ),
                )
                observe('replayTracker', {
                    returned: { keys: tracker.keys, deferredValidationKeys: tracker.deferredValidationKeys },
                })
                observe(
                    'replayNoDeferredList',
                    await settled(async () => {
                        const t2 = { keys: [] as string[], replay: true }
                        const out = await s.prepare(
                            {
                                title: { type: 'string' },
                                optVal: {
                                    type: 'string',
                                    required: false,
                                    validator: { input: makeStandardSchema((v) => ({ value: v })) },
                                },
                            },
                            { title: 'ok' },
                            'create',
                            false,
                            4096,
                            t2,
                        )
                        return { ok: out.title === 'ok', deferredCount: 0 }
                    }),
                )
                observe(
                    'replayMissingRequiredNoDefault',
                    await settled(() =>
                        s.prepare({ must: { type: 'string' } }, {}, 'create', false, 4096, { keys: [], replay: true }),
                    ),
                )
                return
            }

            case 'update-on-update-and-partial': {
                let onUpdateCalls = 0
                const d1 = new Date('2026-04-01T00:00:00.000Z')
                const d2 = new Date('2026-05-01T00:00:00.000Z')
                const fields: FeedbackFields = {
                    title: {
                        type: 'string',
                        validate: makeStandardSchema((v) => ({ value: typeof v === 'string' ? v.trim() : v }), true),
                    },
                    untouched: { type: 'string' },
                    touchedAt: {
                        type: 'date',
                        onUpdate: () => {
                            onUpdateCalls++
                            return d1
                        },
                    },
                }
                observe(
                    'partialUpdate',
                    await settled(() => s.prepare(fields, { title: h.trimInput }, 'update', false, 4096)),
                )
                const explicitOut = await s.prepare(fields, { touchedAt: d2 }, 'update', false, 4096)
                observe('explicitOnUpdateSkipped', {
                    returned: {
                        touchedAt: serializeValue(explicitOut.touchedAt),
                        onUpdateCalls,
                    },
                })
                return
            }

            case 'prepare-rejections': {
                const symInput: Record<string | symbol, unknown> = { [Symbol('s')]: 1 }
                observe(
                    'nonObjectInput',
                    await settled(() => s.prepare({ a: { type: 'string' } }, ['not-obj'], 'create', false, 4096)),
                )
                observe(
                    'symbolKeyInput',
                    await settled(() => s.prepare({ a: { type: 'string' } }, symInput, 'create', false, 4096)),
                )
                let preSizeValCalls = 0
                observe(
                    'preSizeExceeded',
                    await settled(() =>
                        s.prepare(
                            {
                                a: {
                                    type: 'string',
                                    validate: makeStandardSchema((v) => {
                                        preSizeValCalls++
                                        return { value: v }
                                    }),
                                },
                            },
                            { a: 'long-payload' },
                            'create',
                            false,
                            8,
                        ),
                    ),
                )
                observe('preSizeSkippedValidatorCalls', { returned: preSizeValCalls })
                observe(
                    'unknownKey',
                    await settled(() => s.prepare({ a: { type: 'string' } }, { b: 'x' }, 'create', false, 4096)),
                )
                observe(
                    'validationIssues',
                    await settled(() =>
                        s.prepare(
                            {
                                a: {
                                    type: 'string',
                                    validate: makeStandardSchema(() => ({ issues: [{ message: 'no' }] })),
                                },
                            },
                            { a: 'x' },
                            'create',
                            false,
                            4096,
                        ),
                    ),
                )
                observe(
                    'validationThrows',
                    await settled(() =>
                        s.prepare(
                            { a: { type: 'string', validator: { input: makeStandardSchema(() => 'throw') } } },
                            { a: 'x' },
                            'create',
                            false,
                            4096,
                        ),
                    ),
                )
                observe(
                    'generatedUndefinedDef',
                    await settled(() =>
                        s.prepare(
                            { a: { type: 'string', required: false, defaultValue: () => undefined } },
                            {},
                            'create',
                            false,
                            4096,
                        ),
                    ),
                )
                observe(
                    'generatedUndefinedOnUpdate',
                    await settled(() =>
                        s.prepare(
                            { a: { type: 'string', required: false, onUpdate: () => undefined } },
                            {},
                            'update',
                            false,
                            4096,
                        ),
                    ),
                )
                observe(
                    'reqNullWithTransformInputFail',
                    await settled(() =>
                        s.prepare(
                            { a: { type: 'string', transform: { input: (v: unknown) => String(v) } } },
                            { a: null },
                            'create',
                            false,
                            4096,
                        ),
                    ),
                )
                observe(
                    'badStorageTypeAfterValid',
                    await settled(() =>
                        s.prepare(
                            { a: { type: 'number', validate: makeStandardSchema(() => ({ value: 'not-num' })) } },
                            { a: '1' },
                            'create',
                            false,
                            4096,
                        ),
                    ),
                )
                return
            }

            case 'validate-omitted-edge-cases': {
                const fields: FeedbackFields = {
                    optPlain: { type: 'string', required: false },
                    ok: {
                        type: 'string',
                        validator: { input: makeStandardSchema(() => ({ value: 'defaulted' }), true) },
                    },
                    badIssues: {
                        type: 'string',
                        validate: makeStandardSchema(() => ({ issues: [{ message: 'missing' }] })),
                    },
                    badThrows: {
                        type: 'string',
                        validate: makeStandardSchema(() => 'throw'),
                    },
                    badStorage: {
                        type: 'number',
                        validate: makeStandardSchema(() => ({ value: 'oops' })),
                    },
                    customTx: {
                        type: 'string',
                        transform: { input: (v: unknown) => String(v) },
                        validate: makeStandardSchema(() => ({ value: { custom: true } })),
                    },
                }
                observe(
                    'omittedOk',
                    await settled(() => s.validateOmittedFields(fields, ['missing_field', 'optPlain', 'ok'])),
                )
                observe('omittedIssuesFail', await settled(() => s.validateOmittedFields(fields, ['badIssues'])))
                observe('omittedThrowsFail', await settled(() => s.validateOmittedFields(fields, ['badThrows'])))
                observe('omittedBadStorageFail', await settled(() => s.validateOmittedFields(fields, ['badStorage'])))
                observe(
                    'omittedCustomTransformSkipped',
                    await settled(() => s.validateOmittedFields(fields, ['customTx'])),
                )
                return
            }

            case 'present-outputs-and-errors': {
                const row = {
                    id: 'r1',
                    userId: 'u1',
                    state: 'open',
                    revision: 2,
                    createdAt: new Date('2026-01-01T00:00:00.000Z'),
                    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
                    submissionToken: 'tok_secret',
                    submissionFingerprint: 'fp_secret',
                    secret: 'hidden',
                    title: 'hello',
                    plain: 5,
                }
                observe(
                    'presentOk',
                    await settled(() =>
                        s.present(
                            {
                                secret: { type: 'string', returned: false },
                                title: {
                                    type: 'string',
                                    validator: {
                                        output: makeStandardSchema((v) => ({ value: `T:${String(v)}` }), true),
                                    },
                                },
                                plain: { type: 'number' },
                            },
                            row,
                        ),
                    ),
                )
                observe(
                    'presentIssuesFail',
                    await settled(() =>
                        s.present(
                            {
                                title: {
                                    type: 'string',
                                    validator: {
                                        output: makeStandardSchema(() => ({ issues: [{ message: 'bad out' }] })),
                                    },
                                },
                            },
                            row,
                        ),
                    ),
                )
                observe(
                    'presentThrowsFail',
                    await settled(() =>
                        s.present(
                            { title: { type: 'string', validator: { output: makeStandardSchema(() => 'throw') } } },
                            row,
                        ),
                    ),
                )
                return
            }
        }
    },
    check: traceCheck('schema/prepare-omitted-and-present'),
    calibrations: [
        {
            law: 'schema/prepare-omitted-and-present',
            name: 'unmanaged prepare accepting input:false field must fail law',
            history: { constructed: 'create-managed-and-resolve' },
            corrupt: (trace) =>
                replaceAt(trace, 'unmanagedRejectsHidden', () => ({ returned: { hidden: 'ok', visible: 'v' } })),
        },
        {
            law: 'schema/prepare-omitted-and-present',
            name: 'present returning 400 instead of 500 FEEDBACK_OUTPUT must fail law',
            history: { constructed: 'present-outputs-and-errors' },
            corrupt: (trace) =>
                replaceAt(trace, 'presentIssuesFail', () =>
                    failOutcomeRef('OUTPUT', 'Stored feedback field failed output validation', 400),
                ),
        },
    ],
})
