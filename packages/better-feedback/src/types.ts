import type { DBFieldAttribute, DBPrimitive, InferDBValueType } from '@better-auth/core/db'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { Session, User } from 'better-auth'

export type FeedbackJsonValue =
    | null
    | string
    | number
    | boolean
    | FeedbackJsonValue[]
    | { [key: string]: FeedbackJsonValue }
type NativeValue<T extends DBFieldAttribute['type']> = T extends 'json'
    ? FeedbackJsonValue[] | { [key: string]: FeedbackJsonValue }
    : InferDBValueType<T>
// Native adapters can decode the transform's result after invoking it. JSON decoding is
// explicit in this plugin; date/boolean normalization still depends on adapter capabilities.
type DecodedOutput<F extends FeedbackFieldBase, R> = F extends { references: { field: 'id' } }
    ? R extends null | undefined
        ? R
        : string
    : F['type'] extends 'json' | 'string[]' | 'number[]'
      ? R extends string
          ? FeedbackJsonValue
          : R
      : F['type'] extends 'date'
        ? R extends string
            ? R | Date
            : R
        : F['type'] extends 'boolean'
          ? R extends number
              ? R | boolean
              : R
          : R
type AdapterOutput<F extends FeedbackFieldBase> = DecodedOutput<
    F,
    F extends { transform: { output: (...args: never[]) => infer R } } ? Awaited<R> : NativeValue<F['type']>
>
export type FeedbackSession = { user: User & Record<string, unknown>; session: Session } | null
export type FeedbackOperation = 'create' | 'list' | 'read' | 'update' | 'transition' | 'delete'
export type StoredRecord = {
    id: string
    userId: string | null
    state: string
    revision: number
    createdAt: Date
    updatedAt: Date
} & Record<string, unknown>
export type FeedbackAnonymousScopeResolver<K extends string = string> = (context: {
    model: K
    headers: Headers
}) => string | null | Promise<string | null>
export type FeedbackScopeTerm = {
    field: string
    operator?: 'eq' | 'ne' | 'in' | 'lt' | 'lte' | 'gt' | 'gte' | undefined
    value: string | number | boolean | Date | null | readonly string[] | readonly number[]
}
export type FeedbackScope = { where: readonly FeedbackScopeTerm[] }
export type FeedbackAccessContext = {
    model: string
    operation: FeedbackOperation
    session: FeedbackSession
    record: Readonly<StoredRecord> | null
    changes: Readonly<Record<string, unknown>>
    targetState: string | null
    headers: Headers
}
export type FeedbackPolicy = (context: FeedbackAccessContext) => boolean | Promise<boolean>
export type FeedbackListPolicy = (
    context: FeedbackAccessContext,
) => false | FeedbackScope | Promise<false | FeedbackScope>
export type FeedbackHookContext = FeedbackAccessContext & { previous: Readonly<StoredRecord> | null }
export type FeedbackHook = (context: FeedbackHookContext) => void | Promise<void>
export type FeedbackResolveContext<K extends string = string, D extends FeedbackDefinition | undefined = undefined> = {
    model: K
    operation: 'create'
    session: FeedbackSession
    headers: Headers
    changes: D extends FeedbackDefinition ? FeedbackChanges<D['fields']> : Readonly<Record<string, unknown>>
    targetState: D extends FeedbackDefinition ? keyof D['states'] & string : string
}
type BivariantTransformFn = {
    bivarianceHack(this: void, value: unknown): unknown
}['bivarianceHack']

export type FeedbackFieldTransform = {
    input?: BivariantTransformFn | undefined
    output?: BivariantTransformFn | undefined
}

type FeedbackFieldBase = Omit<DBFieldAttribute, 'transform'> & {
    transform?: FeedbackFieldTransform | undefined
}

export type FeedbackField = FeedbackFieldBase & {
    validate?: StandardSchemaV1 | undefined
    resolve?: ((context: FeedbackResolveContext) => DBPrimitive | Promise<DBPrimitive>) | undefined
}
export type FeedbackFields = Record<string, FeedbackField>
export type FeedbackModel = {
    fields: FeedbackFields
    schema?:
        | {
              modelName?: string | undefined
              fields?:
                  | (Partial<
                        Record<'state' | 'revision' | 'createdAt' | 'updatedAt', Pick<DBFieldAttribute, 'fieldName'>>
                    > & {
                        userId?: Pick<DBFieldAttribute, 'fieldName' | 'references'> | undefined
                    })
                  | undefined
          }
        | undefined
    list?:
        | {
              filters?: readonly string[] | undefined
              orderBy?: readonly string[] | undefined
              search?: readonly string[] | undefined
              count?: boolean | undefined
          }
        | undefined
    validate?: StandardSchemaV1 | undefined
    idempotency?:
        | false
        | {
              /** Optional additional restriction on receipt-only replay; receives the current record. */
              replay?: FeedbackPolicy | undefined
              /** Resolve a verified anonymous identity, never a raw client-selected scope. */
              anonymousScope?: FeedbackAnonymousScopeResolver | undefined
          }
        | undefined
    /** Optional anonymous scope resolver dedicated to rate-limit bucketing (overrides idempotency.anonymousScope for rate limiting). */
    rateLimitScope?: FeedbackAnonymousScopeResolver | undefined
    states: Record<
        string,
        {
            default?: boolean | undefined
            hooks?:
                | {
                      beforeEnter?: FeedbackHook | undefined
                      afterEnter?: FeedbackHook | undefined
                      beforeLeave?: FeedbackHook | undefined
                      afterLeave?: FeedbackHook | undefined
                  }
                | undefined
        }
    >
    access?:
        | { [O in FeedbackOperation]?: (O extends 'list' ? FeedbackListPolicy : FeedbackPolicy) | undefined }
        | undefined
    hooks?:
        | {
              [O in FeedbackOperation]?:
                  | { before?: FeedbackHook | undefined; after?: FeedbackHook | undefined }
                  | undefined
          }
        | undefined
}
export type FeedbackModels = Record<string, FeedbackModel>
export type FeedbackDefinition = {
    fields: FeedbackFields
    states: Record<string, unknown>
    idempotency?: unknown
    list?: FeedbackModel['list'] | undefined
}
export type FeedbackDefinitions = Record<string, FeedbackDefinition>
type FeedbackStateHooks = {
    beforeEnter?: FeedbackHook | undefined
    afterEnter?: FeedbackHook | undefined
    beforeLeave?: FeedbackHook | undefined
    afterLeave?: FeedbackHook | undefined
}
export type FeedbackModelDefaults<
    S extends Record<string, { default?: boolean | undefined; hooks?: FeedbackStateHooks | undefined }> = Record<
        string,
        { default?: boolean | undefined; hooks?: FeedbackStateHooks | undefined }
    >,
> = {
    schema?: Omit<NonNullable<FeedbackModel['schema']>, 'modelName'> | undefined
    list?: FeedbackModel['list'] | undefined
    idempotency?: FeedbackModel['idempotency'] | undefined
    rateLimitScope?: FeedbackAnonymousScopeResolver | undefined
    states?: S | undefined
    access?: FeedbackModel['access'] | undefined
    hooks?: FeedbackModel['hooks'] | undefined
}
export type FeedbackAfterHook = `${FeedbackOperation}.after` | 'afterEnter' | 'afterLeave'
export type FeedbackOptions<M extends FeedbackModels> = {
    models: M
    defaults?: FeedbackModelDefaults | undefined
    limits?:
        | {
              maxBytes?: number | undefined
              maxBulk?: number | undefined
              maxPage?: number | undefined
              createsPerMinute?: number | false | undefined
          }
        | undefined
    /** Runs for HTTP and direct API creation. Use a shared atomic rate limiter in production. */
    guard?: ((context: FeedbackAccessContext) => void | Promise<void>) | undefined
    /** Fallback anonymous scope resolver for rate limiting across models without per-model scope overrides. */
    rateLimitScope?: FeedbackAnonymousScopeResolver | undefined
    onHookError?:
        | ((event: {
              model: string
              operation: FeedbackOperation
              id: string | null
              hook: FeedbackAfterHook
              error: unknown
          }) => void | Promise<void>)
        | undefined
}

/** Adapter output, before response validators and returned-field filtering. Available only on the server. */
export type FeedbackStoredRecord<D extends FeedbackDefinition> = Pick<
    StoredRecord,
    'id' | 'userId' | 'revision' | 'createdAt' | 'updatedAt'
> & { state: keyof D['states'] & string } & {
    [K in keyof D['fields']]:
        | AdapterOutput<D['fields'][K]>
        | (D['fields'][K] extends { required: false } ? null | undefined : never)
}
type ValidatedOutput<F extends FeedbackField, S extends StandardSchemaV1> = F['type'] extends 'date'
    ? | Exclude<StandardSchemaV1.InferOutput<S>, string>
      | (Extract<StandardSchemaV1.InferOutput<S>, string> extends never ? never : Date)
    : StandardSchemaV1.InferOutput<S>
type TransformInputValue<F extends FeedbackFieldBase> = F extends {
    transform: { input: (value: infer I) => unknown }
}
    ? Exclude<I, null | undefined>
    : NativeValue<F['type']>
type PreparedValue<F extends FeedbackField> = F extends { validate: infer S extends StandardSchemaV1 }
    ? ValidatedOutput<F, S>
    : F extends { validator: { input: infer S extends StandardSchemaV1 } }
      ? ValidatedOutput<F, S>
      : TransformInputValue<F>
/** Validated native values before adapter input transforms. Partial on updates and receipt replays. */
export type FeedbackChanges<F extends FeedbackFields> = Readonly<
    Partial<{
        [K in keyof F]: PreparedValue<F[K]> | (F[K] extends { required: false } ? null : never)
    }>
>
/** Validated and resolved native values available inside create lifecycle hooks. */
export type FeedbackCreateChanges<F extends FeedbackFields> = Readonly<
    {
        [K in keyof F as F[K] extends { required: false } ? never : K]: Exclude<PreparedValue<F[K]>, undefined>
    } & {
        [K in keyof F as F[K] extends { required: false } ? K : never]?: PreparedValue<F[K]> | null
    }
>
export type FeedbackModelContext<
    K extends string,
    D extends FeedbackDefinition,
    O extends FeedbackOperation = FeedbackOperation,
> = Omit<FeedbackAccessContext, 'model' | 'operation' | 'record' | 'changes' | 'targetState'> & {
    model: K
    operation: O
    record: Readonly<FeedbackStoredRecord<D>> | null
    changes: FeedbackChanges<D['fields']>
    targetState: (keyof D['states'] & string) | null
}
export type FeedbackModelHookContext<
    K extends string,
    D extends FeedbackDefinition,
    O extends FeedbackOperation = FeedbackOperation,
> = Omit<FeedbackModelContext<K, D, O>, 'changes'> & {
    changes: [O] extends ['create'] ? FeedbackCreateChanges<D['fields']> : FeedbackChanges<D['fields']>
    previous: Readonly<FeedbackStoredRecord<D>> | null
}
type ModelHook<K extends string, D extends FeedbackDefinition, O extends FeedbackOperation = FeedbackOperation> = (
    context: FeedbackModelHookContext<K, D, O>,
) => void | Promise<void>
type ModelAccess<K extends string, D extends FeedbackDefinition> = {
    [O in FeedbackOperation]?:
        | ((
              context: FeedbackModelContext<K, D, O>,
          ) => O extends 'list' ? false | FeedbackScope | Promise<false | FeedbackScope> : boolean | Promise<boolean>)
        | undefined
}
type ModelHooks<K extends string, D extends FeedbackDefinition> = {
    [O in FeedbackOperation]?:
        | { before?: ModelHook<K, D, O> | undefined; after?: ModelHook<K, D, O> | undefined }
        | undefined
}
type Definition<F extends FeedbackFields, S> = {
    fields: F
    states: { [T in keyof S & string]: { default?: boolean | undefined } }
}
type HasExplicitStates<T> = [T] extends [never]
    ? false
    : unknown extends T
      ? false
      : [keyof T] extends [never]
        ? false
        : Record<string, unknown> extends T
          ? false
          : [T[keyof T]] extends [never]
            ? false
            : true
type EffectiveStates<S, DS, K> = [S] extends [never]
    ? DS
    : K extends keyof S
      ? HasExplicitStates<S[K]> extends true
          ? S[K]
          : DS
      : DS
type HasExplicitIdempotency<I, K extends PropertyKey> = [I] extends [never]
    ? false
    : string extends keyof I
      ? false
      : K extends keyof I
        ? [Exclude<I[K], undefined>] extends [never]
            ? false
            : unknown extends I[K]
              ? false
              : true
        : false
type EffectiveIdempotency<I, DI, K extends PropertyKey> =
    HasExplicitIdempotency<I, K> extends true ? I[K & keyof I] : DI
type IsIdempotencyDisabled<V> = [V] extends [never] ? false : [V] extends [false] ? true : false
type HasExplicitList<T> = [T] extends [never]
    ? false
    : unknown extends T
      ? false
      : [Exclude<T, undefined>] extends [never]
        ? false
        : Record<string, unknown> extends Exclude<T, undefined>
          ? false
          : [keyof Exclude<T, undefined>] extends [never]
            ? false
            : true
type MergedList<A, B> = {
    [P in keyof A | keyof B]: P extends keyof B ? B[P] : P extends keyof A ? A[P] : never
}
type EffectiveList<L, DL, K> = [L] extends [never]
    ? HasExplicitList<DL> extends true
        ? Exclude<DL, undefined>
        : never
    : K extends keyof L
      ? HasExplicitList<L[K]> extends true
          ? HasExplicitList<DL> extends true
              ? MergedList<Exclude<DL, undefined>, Exclude<L[K], undefined>>
              : Exclude<L[K], undefined>
          : HasExplicitList<DL> extends true
            ? Exclude<DL, undefined>
            : never
      : HasExplicitList<DL> extends true
        ? Exclude<DL, undefined>
        : never
export type InferredModels<
    F extends Record<string, FeedbackFields>,
    S extends Record<string, unknown>,
    I extends Record<string, unknown>,
    DS extends Record<string, unknown> = Record<string, never>,
    DI = undefined,
    L extends Record<string, unknown> = Record<string, never>,
    DL = undefined,
> = {
    [K in keyof F & string]: Definition<F[K], EffectiveStates<S, DS, K>> &
        (IsIdempotencyDisabled<EffectiveIdempotency<I, DI, K>> extends true ? { idempotency: false } : {}) &
        (HasExplicitList<EffectiveList<L, DL, K>> extends true ? { list: EffectiveList<L, DL, K> } : {})
}
/** Separate reverse mappings retain field values and state keys while contextually typing inline callbacks. */
export type InferredFeedbackOptions<
    F extends Record<string, FeedbackFields>,
    S extends Record<string, unknown> = Record<string, never>,
    I extends Record<string, unknown> = Record<string, never>,
    DS extends Record<string, unknown> = Record<string, never>,
    DI extends FeedbackModel['idempotency'] = undefined,
    L extends Record<string, unknown> = Record<string, never>,
    DL extends FeedbackModel['list'] | undefined = undefined,
> = {
    defaults?:
        | {
              schema?: Omit<NonNullable<FeedbackModel['schema']>, 'modelName'> | undefined
              list?: (DL & FeedbackModel['list']) | undefined
              idempotency?: (DI & FeedbackModel['idempotency']) | undefined
              rateLimitScope?: FeedbackAnonymousScopeResolver | undefined
              states?:
                  | {
                        [T in keyof DS]: {
                            default?: boolean | undefined
                            hooks?:
                                | {
                                      beforeEnter?:
                                          | ((
                                                context: FeedbackHookContext & { operation: 'create' | 'transition' },
                                            ) => void | Promise<void>)
                                          | undefined
                                      afterEnter?:
                                          | ((
                                                context: FeedbackHookContext & { operation: 'create' | 'transition' },
                                            ) => void | Promise<void>)
                                          | undefined
                                      beforeLeave?:
                                          | ((
                                                context: FeedbackHookContext & { operation: 'transition' },
                                            ) => void | Promise<void>)
                                          | undefined
                                      afterLeave?:
                                          | ((
                                                context: FeedbackHookContext & { operation: 'transition' },
                                            ) => void | Promise<void>)
                                          | undefined
                                  }
                                | undefined
                        }
                    }
                  | undefined
              access?:
                  | {
                        [O in FeedbackOperation]?:
                            | ((
                                  context: FeedbackAccessContext & { operation: O },
                              ) => O extends 'list'
                                  ? false | FeedbackScope | Promise<false | FeedbackScope>
                                  : boolean | Promise<boolean>)
                            | undefined
                    }
                  | undefined
              hooks?:
                  | {
                        [O in FeedbackOperation]?:
                            | {
                                  before?:
                                      | ((context: FeedbackHookContext & { operation: O }) => void | Promise<void>)
                                      | undefined
                                  after?:
                                      | ((context: FeedbackHookContext & { operation: O }) => void | Promise<void>)
                                      | undefined
                              }
                            | undefined
                    }
                  | undefined
          }
        | undefined
    models: Record<
        string,
        {
            fields: FeedbackFields
            states?: unknown
            schema?: unknown
            list?: unknown
            validate?: unknown
            access?: unknown
            hooks?: unknown
            idempotency?: unknown
            rateLimitScope?: unknown
        }
    > & {
        [K in keyof F]: {
            fields: F[K]
        }
    } & {
        [K in keyof NoInfer<F>]: Pick<FeedbackModel, 'schema' | 'list' | 'validate'> & {
            access?:
                | ModelAccess<
                      K & string,
                      Definition<NoInfer<F>[K & string], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>
                  >
                | undefined
            hooks?:
                | ModelHooks<
                      K & string,
                      Definition<NoInfer<F>[K & string], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>
                  >
                | undefined
            idempotency?:
                | false
                | {
                      replay?:
                          | ((
                                context: FeedbackModelContext<
                                    K & string,
                                    Definition<NoInfer<F>[K & string], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>,
                                    'create'
                                >,
                            ) => boolean | Promise<boolean>)
                          | undefined
                      anonymousScope?: FeedbackAnonymousScopeResolver<K & string> | undefined
                  }
                | undefined
            rateLimitScope?: FeedbackAnonymousScopeResolver<K & string> | undefined
        } & (HasExplicitStates<NoInfer<DS>> extends true
                ? {}
                : { states: Record<string, { default?: boolean | undefined; hooks?: unknown }> })
    } & {
        [K in keyof I]: Pick<FeedbackModel, 'fields' | 'schema' | 'validate'> & {
            idempotency?: I[K]
        }
    } & {
        [K in keyof S]: Pick<FeedbackModel, 'fields' | 'schema' | 'validate'> & {
            states?: {
                [T in keyof S[K]]: {
                    default?: boolean | undefined
                    hooks?:
                        | {
                              beforeEnter?:
                                  | ModelHook<
                                        K & string,
                                        Definition<NoInfer<F>[K & string], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>,
                                        'create' | 'transition'
                                    >
                                  | undefined
                              afterEnter?:
                                  | ModelHook<
                                        K & string,
                                        Definition<NoInfer<F>[K & string], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>,
                                        'create' | 'transition'
                                    >
                                  | undefined
                              beforeLeave?:
                                  | ModelHook<
                                        K & string,
                                        Definition<NoInfer<F>[K & string], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>,
                                        'transition'
                                    >
                                  | undefined
                              afterLeave?:
                                  | ModelHook<
                                        K & string,
                                        Definition<NoInfer<F>[K & string], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>,
                                        'transition'
                                    >
                                  | undefined
                          }
                        | undefined
                }
            }
        }
    } & {
        [K in keyof L]: Pick<FeedbackModel, 'fields' | 'schema' | 'validate'> & {
            list?:
                | {
                      [P in keyof L[K]]: P extends keyof NonNullable<FeedbackModel['list']>
                          ? L[K][P] & NonNullable<FeedbackModel['list']>[P]
                          : never
                  }
                | undefined
        }
    }
} & Omit<FeedbackOptions<FeedbackModels>, 'models' | 'defaults' | 'guard' | 'onHookError'> & {
        guard?:
            | ((
                  context: {
                      [K in keyof NoInfer<F> & string]: FeedbackModelContext<
                          K,
                          Definition<NoInfer<F>[K], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>,
                          'create'
                      >
                  }[keyof NoInfer<F> & string],
              ) => void | Promise<void>)
            | undefined
        onHookError?:
            | ((event: {
                  model: keyof NoInfer<F> & string
                  operation: FeedbackOperation
                  id: string | null
                  hook: FeedbackAfterHook
                  error: unknown
              }) => void | Promise<void>)
            | undefined
    }
type InputValue<F extends FeedbackField> = F extends { validate: infer S extends StandardSchemaV1 }
    ? StandardSchemaV1.InferInput<S>
    : F extends { validator: { input: infer S extends StandardSchemaV1 } }
      ? StandardSchemaV1.InferInput<S>
      : TransformInputValue<F>
type OutputValue<F extends FeedbackField> = F extends { validator: { output: infer S extends StandardSchemaV1 } }
    ? StandardSchemaV1.InferOutput<S>
    : F extends { validate: infer S extends StandardSchemaV1 }
      ? F extends { transform: { input: unknown } } | { transform: { output: unknown } }
          ? AdapterOutput<F>
          : ValidatedOutput<F, S>
      : F extends { validator: { input: infer S extends StandardSchemaV1 } }
        ? F extends { transform: { input: unknown } } | { transform: { output: unknown } }
            ? AdapterOutput<F>
            : ValidatedOutput<F, S>
        : AdapterOutput<F>
type HasDefault<F> = F extends { defaultValue: infer D }
    ? [Exclude<D, undefined>] extends [never]
        ? false
        : true
    : false
type OptionalInput<F extends FeedbackField> =
    HasDefault<F> extends true
        ? true
        : F extends { required: false } | { resolve: (...args: never[]) => unknown }
          ? true
          : undefined extends InputValue<F>
            ? true
            : false
export type FeedbackInput<F extends FeedbackFields> = {
    [K in keyof F as F[K] extends { input: false } ? never : OptionalInput<F[K]> extends true ? never : K]: InputValue<
        F[K]
    >
} & {
    [K in keyof F as F[K] extends { input: false } ? never : OptionalInput<F[K]> extends true ? K : never]?:
        | InputValue<F[K]>
        | (F[K] extends { required: false } ? null : never)
        | undefined
}
export type FeedbackRecord<D extends FeedbackDefinition> = {
    id: string
    userId: string | null
    state: keyof D['states'] & string
    revision: number
    createdAt: Date
    updatedAt: Date
} & {
    [K in keyof D['fields'] as D['fields'][K] extends { returned: false } ? never : K]:
        | OutputValue<D['fields'][K]>
        | (D['fields'][K] extends { required: false } ? null | undefined : never)
}
export type FeedbackHookStatus = 'completed' | 'failed' | 'skipped'
export type FeedbackHookResult = { status: FeedbackHookStatus; failed: string[] }
export type FeedbackDeleteResult = { deleted: true; hooks: FeedbackHookResult }
export type FeedbackCreateBody<M extends FeedbackDefinitions> = {
    [K in keyof M & string]: { model: K; data: FeedbackInput<M[K]['fields']> } & (M[K] extends {
        idempotency: false
    }
        ? { idempotencyKey?: never }
        : { idempotencyKey: string })
}[keyof M & string]
export type FeedbackCreateResult<M extends FeedbackDefinitions = FeedbackDefinitions> = {
    [K in keyof M & string]:
        | (FeedbackMutationResult<Pick<M, K>> & { accepted: true; replayed: false })
        | (M[K] extends { idempotency: false } ? never : { model: K; id: string; accepted: true; replayed: true })
}[keyof M & string]
export type FeedbackTargetBody<M extends FeedbackDefinitions> = { model: keyof M & string; id: string }
type ExactPartial<T> = { [P in keyof T]?: T[P] | undefined }
export type FeedbackUpdateBody<M extends FeedbackDefinitions> = {
    [K in keyof M & string]: {
        model: K
        id: string
        revision: number
        data: ExactPartial<FeedbackInput<M[K]['fields']>>
    }
}[keyof M & string]
export type FeedbackTransitionBody<M extends FeedbackDefinitions> = {
    [K in keyof M & string]: { model: K; id: string; revision: number; state: keyof M[K]['states'] & string }
}[keyof M & string]
export type FeedbackMutationResult<M extends FeedbackDefinitions = FeedbackDefinitions> = {
    [K in keyof M & string]: {
        model: K
        id: string
        revision: number
        record: FeedbackRecord<M[K]> | null
        output: 'ok' | 'failed'
        hooks: FeedbackHookResult
        changed: boolean
    }
}[keyof M & string]
export type FeedbackListQuery = {
    cursor?: string | undefined
    limit?: number | undefined
    filters?: readonly FeedbackScopeTerm[] | undefined
    orderBy?: { field: string; direction: 'asc' | 'desc' } | undefined
    search?: { field: string; term: string } | undefined
    count?: boolean | undefined
}
export type FeedbackListBody<M extends FeedbackDefinitions> = FeedbackListQuery & { model: keyof M & string }
export type FeedbackReadResult<M extends FeedbackDefinitions = FeedbackDefinitions> = {
    [K in keyof M & string]: { model: K; record: FeedbackRecord<M[K]>; hooks: FeedbackHookResult }
}[keyof M & string]
export type FeedbackListResult<M extends FeedbackDefinitions = FeedbackDefinitions> = {
    [K in keyof M & string]: {
        model: K
        records: FeedbackRecord<M[K]>[]
        nextCursor: string | null
        hasMore: boolean
        count?: number | undefined
        hooks: FeedbackHookResult
    }
}[keyof M & string]
export type FeedbackBulkBody<M extends FeedbackDefinitions> = {
    items: (
        | (FeedbackTransitionBody<M> & { operation: 'transition' })
        | (FeedbackUpdateBody<M> & { operation: 'update' })
        | (FeedbackTargetBody<M> & { revision: number; operation: 'delete' })
    )[]
}
export type FeedbackBulkResult<M extends FeedbackDefinitions = FeedbackDefinitions> = {
    results: (
        | { status: 'success'; result: FeedbackMutationResult<M> | FeedbackDeleteResult }
        | { status: 'failed'; id: string; error: { code: string; message: string } }
    )[]
}

export type FeedbackMaintenanceBody<M extends FeedbackDefinitions> = {
    [K in keyof M & string]:
        | {
              operation: 'create'
              model: K
              data: {
                  [P in keyof M[K]['fields'] as OptionalInput<M[K]['fields'][P]> extends true ? never : P]: InputValue<
                      M[K]['fields'][P]
                  >
              } & {
                  [P in keyof M[K]['fields'] as OptionalInput<M[K]['fields'][P]> extends true ? P : never]?:
                      | InputValue<M[K]['fields'][P]>
                      | (M[K]['fields'][P] extends { required: false } ? null : never)
                      | undefined
              }
              userId?: string | null | undefined
              state?: (keyof M[K]['states'] & string) | undefined
              idempotencyKey?: (M[K] extends { idempotency: false } ? never : string) | undefined
          }
        | {
              operation: 'update'
              model: K
              id: string
              revision: number
              data: {
                  [P in keyof M[K]['fields']]?:
                      | InputValue<M[K]['fields'][P]>
                      | (M[K]['fields'][P] extends { required: false } ? null : never)
                      | undefined
              }
          }
        | (FeedbackTransitionBody<Pick<M, K>> & { operation: 'transition' })
        | (FeedbackTargetBody<Pick<M, K>> & { operation: 'delete'; revision: number })
}[keyof M & string]
