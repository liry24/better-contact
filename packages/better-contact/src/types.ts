import type { DBFieldAttribute, DBPrimitive, InferDBValueType } from '@better-auth/core/db'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { Session, User } from 'better-auth'

export type ContactJsonValue =
    | null
    | string
    | number
    | boolean
    | ContactJsonValue[]
    | { [key: string]: ContactJsonValue }
type NativeValue<T extends DBFieldAttribute['type']> = T extends 'json'
    ? ContactJsonValue[] | { [key: string]: ContactJsonValue }
    : InferDBValueType<T>
// Native adapters can decode the transform's result after invoking it. JSON decoding is
// explicit in this plugin; date/boolean normalization still depends on adapter capabilities.
type DecodedOutput<F extends DBFieldAttribute, R> = F extends { references: { field: 'id' } }
    ? R extends null | undefined
        ? R
        : string
    : F['type'] extends 'json' | 'string[]' | 'number[]'
      ? R extends string
          ? ContactJsonValue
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
type AdapterOutput<F extends DBFieldAttribute> = DecodedOutput<
    F,
    F extends { transform: { output: (...args: never[]) => infer R } } ? Awaited<R> : NativeValue<F['type']>
>
export type ContactSession = { user: User & Record<string, unknown>; session: Session } | null
export type ContactOperation = 'create' | 'list' | 'read' | 'update' | 'transition' | 'delete'
export type StoredRecord = {
    id: string
    userId: string | null
    state: string
    revision: number
    createdAt: Date
    updatedAt: Date
} & Record<string, unknown>
export type ContactAnonymousScopeResolver<K extends string = string> = (context: {
    model: K
    headers: Headers
}) => string | null | Promise<string | null>
export type ContactScopeTerm = {
    field: string
    operator?: 'eq' | 'ne' | 'in' | 'lt' | 'lte' | 'gt' | 'gte' | undefined
    value: string | number | boolean | Date | null | readonly string[] | readonly number[]
}
export type ContactScope = { where: readonly ContactScopeTerm[] }
export type ContactAccessContext = {
    model: string
    operation: ContactOperation
    session: ContactSession
    record: Readonly<StoredRecord> | null
    changes: Readonly<Record<string, unknown>>
    targetState: string | null
    headers: Headers
}
export type ContactPolicy = (context: ContactAccessContext) => boolean | Promise<boolean>
export type ContactListPolicy = (context: ContactAccessContext) => false | ContactScope | Promise<false | ContactScope>
export type ContactHookContext = ContactAccessContext & { previous: Readonly<StoredRecord> | null }
export type ContactHook = (context: ContactHookContext) => void | Promise<void>
export type ContactResolveContext<K extends string = string, D extends ContactDefinition | undefined = undefined> = {
    model: K
    operation: 'create'
    session: ContactSession
    headers: Headers
    changes: D extends ContactDefinition ? ContactChanges<D['fields']> : Readonly<Record<string, unknown>>
    targetState: D extends ContactDefinition ? keyof D['states'] & string : string
}
export type ContactField = DBFieldAttribute & {
    validate?: StandardSchemaV1 | undefined
    resolve?: ((context: ContactResolveContext) => DBPrimitive | Promise<DBPrimitive>) | undefined
}
export type ContactFields = Record<string, ContactField>
export type ContactModel = {
    fields: ContactFields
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
              replay?: ContactPolicy | undefined
              /** Resolve a verified anonymous identity, never a raw client-selected scope. */
              anonymousScope?: ContactAnonymousScopeResolver | undefined
          }
        | undefined
    /** Optional anonymous scope resolver dedicated to rate-limit bucketing (overrides idempotency.anonymousScope for rate limiting). */
    rateLimitScope?: ContactAnonymousScopeResolver | undefined
    states: Record<
        string,
        {
            default?: boolean | undefined
            hooks?:
                | {
                      beforeEnter?: ContactHook | undefined
                      afterEnter?: ContactHook | undefined
                      beforeLeave?: ContactHook | undefined
                      afterLeave?: ContactHook | undefined
                  }
                | undefined
        }
    >
    access?:
        | { [O in ContactOperation]?: (O extends 'list' ? ContactListPolicy : ContactPolicy) | undefined }
        | undefined
    hooks?:
        | {
              [O in ContactOperation]?:
                  | { before?: ContactHook | undefined; after?: ContactHook | undefined }
                  | undefined
          }
        | undefined
}
export type ContactModels = Record<string, ContactModel>
export type ContactDefinition = {
    fields: ContactFields
    states: Record<string, unknown>
    idempotency?: unknown
    list?: ContactModel['list'] | undefined
}
export type ContactDefinitions = Record<string, ContactDefinition>
type ContactStateHooks = {
    beforeEnter?: ContactHook | undefined
    afterEnter?: ContactHook | undefined
    beforeLeave?: ContactHook | undefined
    afterLeave?: ContactHook | undefined
}
export type ContactModelDefaults<
    S extends Record<string, { default?: boolean | undefined; hooks?: ContactStateHooks | undefined }> = Record<
        string,
        { default?: boolean | undefined; hooks?: ContactStateHooks | undefined }
    >,
> = {
    schema?: Omit<NonNullable<ContactModel['schema']>, 'modelName'> | undefined
    list?: ContactModel['list'] | undefined
    idempotency?: ContactModel['idempotency'] | undefined
    rateLimitScope?: ContactAnonymousScopeResolver | undefined
    states?: S | undefined
    access?: ContactModel['access'] | undefined
    hooks?: ContactModel['hooks'] | undefined
}
export type ContactAfterHook = `${ContactOperation}.after` | 'afterEnter' | 'afterLeave'
export type ContactOptions<M extends ContactModels> = {
    models: M
    defaults?: ContactModelDefaults | undefined
    limits?:
        | {
              maxBytes?: number | undefined
              maxBulk?: number | undefined
              maxPage?: number | undefined
              createsPerMinute?: number | false | undefined
          }
        | undefined
    /** Runs for HTTP and direct API creation. Use a shared atomic rate limiter in production. */
    guard?: ((context: ContactAccessContext) => void | Promise<void>) | undefined
    /** Fallback anonymous scope resolver for rate limiting across models without per-model scope overrides. */
    rateLimitScope?: ContactAnonymousScopeResolver | undefined
    onHookError?:
        | ((event: {
              model: string
              operation: ContactOperation
              id: string | null
              hook: ContactAfterHook
              error: unknown
          }) => void | Promise<void>)
        | undefined
}

/** Adapter output, before response validators and returned-field filtering. Available only on the server. */
export type ContactStoredRecord<D extends ContactDefinition> = Pick<
    StoredRecord,
    'id' | 'userId' | 'revision' | 'createdAt' | 'updatedAt'
> & { state: keyof D['states'] & string } & {
    [K in keyof D['fields']]:
        | AdapterOutput<D['fields'][K]>
        | (D['fields'][K] extends { required: false } ? null | undefined : never)
}
type ValidatedOutput<F extends ContactField, S extends StandardSchemaV1> = F['type'] extends 'date'
    ? | Exclude<StandardSchemaV1.InferOutput<S>, string>
      | (Extract<StandardSchemaV1.InferOutput<S>, string> extends never ? never : Date)
    : StandardSchemaV1.InferOutput<S>
type PreparedValue<F extends ContactField> = F extends { validate: infer S extends StandardSchemaV1 }
    ? ValidatedOutput<F, S>
    : F extends { validator: { input: infer S extends StandardSchemaV1 } }
      ? ValidatedOutput<F, S>
      : NativeValue<F['type']>
/** Validated native values before adapter input transforms. Partial on updates and receipt replays. */
export type ContactChanges<F extends ContactFields> = Readonly<
    Partial<{
        [K in keyof F]: PreparedValue<F[K]> | (F[K] extends { required: false } ? null : never)
    }>
>
/** Validated and resolved native values available inside create lifecycle hooks. */
export type ContactCreateChanges<F extends ContactFields> = Readonly<
    {
        [K in keyof F as F[K] extends { required: false } ? never : K]: Exclude<PreparedValue<F[K]>, undefined>
    } & {
        [K in keyof F as F[K] extends { required: false } ? K : never]?: PreparedValue<F[K]> | null
    }
>
export type ContactModelContext<
    K extends string,
    D extends ContactDefinition,
    O extends ContactOperation = ContactOperation,
> = Omit<ContactAccessContext, 'model' | 'operation' | 'record' | 'changes' | 'targetState'> & {
    model: K
    operation: O
    record: Readonly<ContactStoredRecord<D>> | null
    changes: ContactChanges<D['fields']>
    targetState: (keyof D['states'] & string) | null
}
export type ContactModelHookContext<
    K extends string,
    D extends ContactDefinition,
    O extends ContactOperation = ContactOperation,
> = Omit<ContactModelContext<K, D, O>, 'changes'> & {
    changes: [O] extends ['create'] ? ContactCreateChanges<D['fields']> : ContactChanges<D['fields']>
    previous: Readonly<ContactStoredRecord<D>> | null
}
type ModelHook<K extends string, D extends ContactDefinition, O extends ContactOperation = ContactOperation> = (
    context: ContactModelHookContext<K, D, O>,
) => void | Promise<void>
type ModelAccess<K extends string, D extends ContactDefinition> = {
    [O in ContactOperation]?:
        | ((
              context: ContactModelContext<K, D, O>,
          ) => O extends 'list' ? false | ContactScope | Promise<false | ContactScope> : boolean | Promise<boolean>)
        | undefined
}
type ModelHooks<K extends string, D extends ContactDefinition> = {
    [O in ContactOperation]?:
        | { before?: ModelHook<K, D, O> | undefined; after?: ModelHook<K, D, O> | undefined }
        | undefined
}
type Definition<F extends ContactFields, S> = {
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
    F extends Record<string, ContactFields>,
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
export type InferredContactOptions<
    F extends Record<string, ContactFields>,
    S extends Record<string, unknown> = Record<string, never>,
    I extends Record<string, unknown> = Record<string, never>,
    DS extends Record<string, unknown> = Record<string, never>,
    DI extends ContactModel['idempotency'] = undefined,
    L extends Record<string, unknown> = Record<string, never>,
    DL extends ContactModel['list'] | undefined = undefined,
> = {
    defaults?:
        | {
              schema?: Omit<NonNullable<ContactModel['schema']>, 'modelName'> | undefined
              list?: (DL & ContactModel['list']) | undefined
              idempotency?: (DI & ContactModel['idempotency']) | undefined
              rateLimitScope?: ContactAnonymousScopeResolver | undefined
              states?:
                  | {
                        [T in keyof DS]: {
                            default?: boolean | undefined
                            hooks?:
                                | {
                                      beforeEnter?:
                                          | ((
                                                context: ContactHookContext & { operation: 'create' | 'transition' },
                                            ) => void | Promise<void>)
                                          | undefined
                                      afterEnter?:
                                          | ((
                                                context: ContactHookContext & { operation: 'create' | 'transition' },
                                            ) => void | Promise<void>)
                                          | undefined
                                      beforeLeave?:
                                          | ((
                                                context: ContactHookContext & { operation: 'transition' },
                                            ) => void | Promise<void>)
                                          | undefined
                                      afterLeave?:
                                          | ((
                                                context: ContactHookContext & { operation: 'transition' },
                                            ) => void | Promise<void>)
                                          | undefined
                                  }
                                | undefined
                        }
                    }
                  | undefined
              access?:
                  | {
                        [O in ContactOperation]?:
                            | ((
                                  context: ContactAccessContext & { operation: O },
                              ) => O extends 'list'
                                  ? false | ContactScope | Promise<false | ContactScope>
                                  : boolean | Promise<boolean>)
                            | undefined
                    }
                  | undefined
              hooks?:
                  | {
                        [O in ContactOperation]?:
                            | {
                                  before?:
                                      | ((context: ContactHookContext & { operation: O }) => void | Promise<void>)
                                      | undefined
                                  after?:
                                      | ((context: ContactHookContext & { operation: O }) => void | Promise<void>)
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
            fields: ContactFields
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
        [K in keyof NoInfer<F>]: Pick<ContactModel, 'schema' | 'list' | 'validate'> & {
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
                                context: ContactModelContext<
                                    K & string,
                                    Definition<NoInfer<F>[K & string], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>,
                                    'create'
                                >,
                            ) => boolean | Promise<boolean>)
                          | undefined
                      anonymousScope?: ContactAnonymousScopeResolver<K & string> | undefined
                  }
                | undefined
            rateLimitScope?: ContactAnonymousScopeResolver<K & string> | undefined
        } & (HasExplicitStates<NoInfer<DS>> extends true
                ? {}
                : { states: Record<string, { default?: boolean | undefined; hooks?: unknown }> })
    } & {
        [K in keyof I]: Pick<ContactModel, 'fields' | 'schema' | 'validate'> & {
            idempotency?: I[K]
        }
    } & {
        [K in keyof S]: Pick<ContactModel, 'fields' | 'schema' | 'validate'> & {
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
        [K in keyof L]: Pick<ContactModel, 'fields' | 'schema' | 'validate'> & {
            list?:
                | {
                      [P in keyof L[K]]: P extends keyof NonNullable<ContactModel['list']>
                          ? L[K][P] & NonNullable<ContactModel['list']>[P]
                          : never
                  }
                | undefined
        }
    }
} & Omit<ContactOptions<ContactModels>, 'models' | 'defaults' | 'guard' | 'onHookError'> & {
        guard?:
            | ((
                  context: {
                      [K in keyof NoInfer<F> & string]: ContactModelContext<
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
                  operation: ContactOperation
                  id: string | null
                  hook: ContactAfterHook
                  error: unknown
              }) => void | Promise<void>)
            | undefined
    }
type InputValue<F extends ContactField> = F extends { validate: infer S extends StandardSchemaV1 }
    ? StandardSchemaV1.InferInput<S>
    : F extends { validator: { input: infer S extends StandardSchemaV1 } }
      ? StandardSchemaV1.InferInput<S>
      : NativeValue<F['type']>
type OutputValue<F extends ContactField> = F extends { validator: { output: infer S extends StandardSchemaV1 } }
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
type OptionalInput<F extends ContactField> = F extends
    | { required: false }
    | { defaultValue: unknown }
    | { resolve: unknown }
    ? true
    : undefined extends InputValue<F>
      ? true
      : false
export type ContactInput<F extends ContactFields> = {
    [K in keyof F as F[K] extends { input: false } ? never : OptionalInput<F[K]> extends true ? never : K]: InputValue<
        F[K]
    >
} & {
    [K in keyof F as F[K] extends { input: false } ? never : OptionalInput<F[K]> extends true ? K : never]?:
        | InputValue<F[K]>
        | (F[K] extends { required: false } ? null : never)
        | undefined
}
export type ContactRecord<D extends ContactDefinition> = {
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
export type ContactHookStatus = 'completed' | 'failed' | 'skipped'
export type ContactHookResult = { status: ContactHookStatus; failed: string[] }
export type ContactDeleteResult = { deleted: true; hooks: ContactHookResult }
export type ContactCreateBody<M extends ContactDefinitions> = {
    [K in keyof M & string]: { model: K; data: ContactInput<M[K]['fields']> } & (M[K] extends {
        idempotency: false
    }
        ? { idempotencyKey?: never }
        : { idempotencyKey: string })
}[keyof M & string]
export type ContactCreateResult<M extends ContactDefinitions = ContactDefinitions> = {
    [K in keyof M & string]:
        | (ContactMutationResult<Pick<M, K>> & { accepted: true; replayed: false })
        | (M[K] extends { idempotency: false } ? never : { model: K; id: string; accepted: true; replayed: true })
}[keyof M & string]
export type ContactTargetBody<M extends ContactDefinitions> = { model: keyof M & string; id: string }
type ExactPartial<T> = { [P in keyof T]?: T[P] | undefined }
export type ContactUpdateBody<M extends ContactDefinitions> = {
    [K in keyof M & string]: {
        model: K
        id: string
        revision: number
        data: ExactPartial<ContactInput<M[K]['fields']>>
    }
}[keyof M & string]
export type ContactTransitionBody<M extends ContactDefinitions> = {
    [K in keyof M & string]: { model: K; id: string; revision: number; state: keyof M[K]['states'] & string }
}[keyof M & string]
export type ContactMutationResult<M extends ContactDefinitions = ContactDefinitions> = {
    [K in keyof M & string]: {
        model: K
        id: string
        revision: number
        record: ContactRecord<M[K]> | null
        output: 'ok' | 'failed'
        hooks: ContactHookResult
        changed: boolean
    }
}[keyof M & string]
export type ContactListQuery = {
    cursor?: string | undefined
    limit?: number | undefined
    filters?: readonly ContactScopeTerm[] | undefined
    orderBy?: { field: string; direction: 'asc' | 'desc' } | undefined
    search?: { field: string; term: string } | undefined
    count?: boolean | undefined
}
export type ContactListBody<M extends ContactDefinitions> = ContactListQuery & { model: keyof M & string }
export type ContactReadResult<M extends ContactDefinitions = ContactDefinitions> = {
    [K in keyof M & string]: { model: K; record: ContactRecord<M[K]>; hooks: ContactHookResult }
}[keyof M & string]
export type ContactListResult<M extends ContactDefinitions = ContactDefinitions> = {
    [K in keyof M & string]: {
        model: K
        records: ContactRecord<M[K]>[]
        nextCursor: string | null
        hasMore: boolean
        count?: number | undefined
        hooks: ContactHookResult
    }
}[keyof M & string]
export type ContactBulkBody<M extends ContactDefinitions> = {
    items: (
        | (ContactTransitionBody<M> & { operation: 'transition' })
        | (ContactUpdateBody<M> & { operation: 'update' })
        | (ContactTargetBody<M> & { revision: number; operation: 'delete' })
    )[]
}
export type ContactBulkResult<M extends ContactDefinitions = ContactDefinitions> = {
    results: (
        | { status: 'success'; result: ContactMutationResult<M> | ContactDeleteResult }
        | { status: 'failed'; id: string; error: { code: string; message: string } }
    )[]
}

export type ContactMaintenanceBody<M extends ContactDefinitions> = {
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
        | (ContactTransitionBody<Pick<M, K>> & { operation: 'transition' })
        | (ContactTargetBody<Pick<M, K>> & { operation: 'delete'; revision: number })
}[keyof M & string]
