import type { ContactStaffListPolicyOptions } from './policy'
import { contactPolicy } from './policy'
import type {
    ContactAnonymousScopeResolver,
    ContactChanges,
    ContactCreateChanges,
    ContactDefinition,
    ContactFields,
    ContactHookContext,
    ContactModel,
    ContactModelContext,
    ContactOperation,
    ContactPolicy,
    ContactScope,
    ContactStoredRecord,
} from './types'

export type UserDeleteAction = 'set null' | 'cascade' | 'restrict' | 'no action'

export type DefinedStates<Keys extends readonly [string, ...string[]]> = {
    [K in Keys[number]]: { default?: boolean | undefined }
}

/** Declares model states with the first key marked `{ default: true }` and remaining keys `{}`. */
export function defineStates<const Keys extends readonly [string, ...string[]]>(keys: Keys): DefinedStates<Keys> {
    if (!Array.isArray(keys) || !keys.length) {
        throw new Error('defineStates requires at least one state key')
    }
    const seen = new Set<string>()
    const result: Record<string, { default?: boolean | undefined }> = {}
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i]
        if (typeof key !== 'string' || !key.length) {
            throw new Error('defineStates requires non-empty string state keys')
        }
        if (seen.has(key)) {
            throw new Error(`Duplicate state key in defineStates: ${key}`)
        }
        seen.add(key)
        result[key] = i === 0 ? { default: true } : {}
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Every key in Keys is populated above.
    return result as DefinedStates<Keys>
}

const allowedDeleteActions = new Set<UserDeleteAction>(['set null', 'cascade', 'restrict', 'no action'])

/** Builds a `schema` mapping linking `userId` to `user.id` with the chosen deletion behavior. */
export function userReference(onDelete: UserDeleteAction = 'set null'): NonNullable<ContactModel['schema']> {
    if (!allowedDeleteActions.has(onDelete)) {
        throw new Error(`Unsupported userReference onDelete action: ${onDelete}`)
    }
    return {
        fields: {
            userId: {
                references: {
                    model: 'user',
                    field: 'id',
                    onDelete,
                },
            },
        },
    }
}

type DefaultPublicFormStates = DefinedStates<readonly ['received']>
type DefaultInquiryStates = DefinedStates<readonly ['open', 'answered', 'closed']>
type DefaultTicketStates = DefinedStates<readonly ['open', 'in_progress', 'resolved', 'closed']>

type PresetDefinition<F extends ContactFields, S> = {
    fields: F
    states: { [T in keyof S & string]: { default?: boolean | undefined } }
}

type PresetEffectiveStates<S, Default> = [S] extends [never] ? Default : undefined extends S ? Default : S

type IsPresetIdempotencyFalse<I> = [I] extends [never]
    ? false
    : undefined extends I
      ? false
      : [I] extends [false]
        ? true
        : false

type PresetHasList<L> = [L] extends [never] ? false : undefined extends L ? false : true

type PresetAccess<D extends ContactDefinition> = {
    [O in ContactOperation]?:
        | ((
              context: Omit<ContactModelContext<string, D, O>, 'record' | 'changes' | 'targetState'> & {
                  record: Readonly<ContactStoredRecord<D>> | null
                  changes: ContactChanges<D['fields']>
                  targetState: (keyof D['states'] & string) | null
              },
          ) => O extends 'list' ? false | ContactScope | Promise<false | ContactScope> : boolean | Promise<boolean>)
        | undefined
}

type PresetHook<D extends ContactDefinition, O extends ContactOperation> = (
    context: Omit<ContactHookContext, 'model' | 'operation' | 'record' | 'changes' | 'targetState'> & {
        model: string
        operation: O
        record: Readonly<ContactStoredRecord<D>> | null
        changes: [O] extends ['create'] ? ContactCreateChanges<D['fields']> : ContactChanges<D['fields']>
        targetState: (keyof D['states'] & string) | null
    },
) => void | Promise<void>

type PresetHooks<D extends ContactDefinition> = {
    [O in ContactOperation]?:
        | { before?: PresetHook<D, O> | undefined; after?: PresetHook<D, O> | undefined }
        | undefined
}

type PresetBaseListField = 'id' | 'userId' | 'state' | 'createdAt' | 'updatedAt'
type PresetListField<F extends ContactFields> = (keyof F & string) | PresetBaseListField
type PresetListConfig<Field extends string = string> = {
    filters?: readonly Field[] | undefined
    orderBy?: readonly Field[] | undefined
    search?: readonly Field[] | undefined
    count?: boolean | undefined
}

type PresetSharedOptions<F extends ContactFields, S, D extends ContactDefinition, L> = {
    fields: F
    states?: S | undefined
    schema?: ContactModel['schema'] | undefined
    list?: L | undefined
    validate?: ContactModel['validate'] | undefined
    access?: PresetAccess<D> | undefined
    hooks?: PresetHooks<D> | undefined
}

function mergeAccess(
    defaults: NonNullable<ContactModel['access']>,
    overrides?: Record<string, unknown>,
): ContactModel['access'] {
    if (!overrides) return defaults
    return {
        ...defaults,
        ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)),
    }
}

function mergeUserSchema(
    onUserDelete: UserDeleteAction | undefined,
    schema?: ContactModel['schema'],
): NonNullable<ContactModel['schema']> {
    const base = userReference(onUserDelete ?? 'set null')
    if (!schema) return base
    return {
        ...(schema.modelName !== undefined ? { modelName: schema.modelName } : {}),
        fields: {
            ...base.fields,
            ...schema.fields,
        },
    }
}

export type PublicFormOptions<
    F extends ContactFields = ContactFields,
    S extends ContactModel['states'] | undefined = undefined,
    I extends false | undefined = undefined,
    L extends PresetListConfig<PresetListField<NoInfer<F>> | (string & {})> | undefined = undefined,
> = PresetSharedOptions<
    F,
    S,
    PresetDefinition<NoInfer<F>, PresetEffectiveStates<NoInfer<S>, DefaultPublicFormStates>>,
    L
> &
    (
        | {
              anonymousScope: ContactAnonymousScopeResolver
              replay?: ContactPolicy | undefined
              rateLimitScope?: ContactAnonymousScopeResolver | undefined
              idempotency?: undefined
          }
        | {
              idempotency: false
              anonymousScope?: never
              replay?: never
              rateLimitScope?: ContactAnonymousScopeResolver | undefined
          }
    ) & {
        idempotency?: I
    }

/** Preset for unauthenticated/public submission forms requiring explicit idempotency or rate-limit protection. */
export function publicForm<
    const F extends ContactFields,
    const S extends ContactModel['states'] | undefined = undefined,
    const I extends false | undefined = undefined,
    const L extends PresetListConfig<PresetListField<NoInfer<F>> | (string & {})> | undefined = undefined,
>(
    options: PublicFormOptions<F, S, I, L>,
): {
    fields: F
    states: PresetEffectiveStates<S, DefaultPublicFormStates>
    access: ContactModel['access']
    schema?: ContactModel['schema'] | undefined
    validate?: ContactModel['validate'] | undefined
    hooks?: ContactModel['hooks'] | undefined
    rateLimitScope?: ContactAnonymousScopeResolver | undefined
} & (IsPresetIdempotencyFalse<I> extends true
    ? { idempotency: false }
    : {
          idempotency: {
              anonymousScope: ContactAnonymousScopeResolver
              replay?: ContactPolicy | undefined
          }
      }) &
    (PresetHasList<L> extends true ? { list: L } : {}) {
    const hasIdempotencyFalse = options.idempotency === false
    const hasAnonymousScope = options.anonymousScope !== undefined
    if (hasIdempotencyFalse && hasAnonymousScope) {
        throw new Error('publicForm cannot combine idempotency: false with anonymousScope')
    }
    if (!hasIdempotencyFalse && !hasAnonymousScope) {
        throw new Error('publicForm requires either anonymousScope or idempotency: false')
    }
    if (hasIdempotencyFalse && options.replay !== undefined) {
        throw new Error('publicForm cannot combine idempotency: false with replay')
    }
    if (hasAnonymousScope && typeof options.anonymousScope !== 'function') {
        throw new Error('publicForm anonymousScope must be a function')
    }
    if (options.replay !== undefined && typeof options.replay !== 'function') {
        throw new Error('publicForm replay must be a function')
    }

    const states = options.states ?? defineStates(['received'])
    const idempotency = hasIdempotencyFalse
        ? (false as const)
        : {
              anonymousScope: options.anonymousScope!,
              ...(options.replay !== undefined ? { replay: options.replay } : {}),
          }
    const result = {
        fields: options.fields,
        states,
        idempotency,
        access: mergeAccess({ create: contactPolicy.anyone() }, options.access),
        ...(options.schema !== undefined ? { schema: options.schema } : {}),
        ...(options.list !== undefined ? { list: options.list } : {}),
        ...(options.validate !== undefined ? { validate: options.validate } : {}),
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Contravariant hook context narrows identically per model.
        ...(options.hooks !== undefined ? { hooks: options.hooks as ContactModel['hooks'] } : {}),
        ...(options.rateLimitScope !== undefined ? { rateLimitScope: options.rateLimitScope } : {}),
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Conditional preset branches preserve F, S, I, L inference.
    return result as unknown as ReturnType<typeof publicForm<F, S, I, L>>
}

export type UserInquiryOptions<
    F extends ContactFields = ContactFields,
    S extends ContactModel['states'] | undefined = undefined,
    I extends ContactModel['idempotency'] | undefined = undefined,
    L extends PresetListConfig<PresetListField<NoInfer<F>> | (string & {})> | undefined = undefined,
> = PresetSharedOptions<
    F,
    S,
    PresetDefinition<NoInfer<F>, PresetEffectiveStates<NoInfer<S>, DefaultInquiryStates>>,
    L
> & {
    idempotency?: I | undefined
    rateLimitScope?: ContactAnonymousScopeResolver | undefined
    onUserDelete?: UserDeleteAction | undefined
    ownerField?: string | undefined
    staffRoles?: string | readonly string[] | undefined
    roleOptions?: ContactStaffListPolicyOptions | undefined
    editableInStates?: readonly (keyof PresetEffectiveStates<NoInfer<S>, DefaultInquiryStates> & string)[] | undefined
}

/** Preset for authenticated user inquiries with optional staff moderation and state-gated owner edits. */
export function userInquiry<
    const F extends ContactFields,
    const S extends ContactModel['states'] | undefined = undefined,
    const I extends ContactModel['idempotency'] | undefined = undefined,
    const L extends PresetListConfig<PresetListField<NoInfer<F>> | (string & {})> | undefined = undefined,
>(
    options: UserInquiryOptions<F, S, I, L>,
): {
    fields: F
    states: PresetEffectiveStates<S, DefaultInquiryStates>
    schema: NonNullable<ContactModel['schema']>
    access: ContactModel['access']
    validate?: ContactModel['validate'] | undefined
    hooks?: ContactModel['hooks'] | undefined
    rateLimitScope?: ContactAnonymousScopeResolver | undefined
} & (IsPresetIdempotencyFalse<I> extends true ? { idempotency: false } : { idempotency?: I | undefined }) &
    (PresetHasList<L> extends true ? { list: L } : {}) {
    const ownerField = options.ownerField ?? options.roleOptions?.ownerField ?? 'userId'
    const owner = contactPolicy.owner(ownerField)
    const staff = options.staffRoles !== undefined ? contactPolicy.role(options.staffRoles, options.roleOptions) : null
    const ownerEditable =
        options.editableInStates !== undefined
            ? contactPolicy.all(owner, contactPolicy.whenState(options.editableInStates))
            : null

    const baseAccess: NonNullable<ContactModel['access']> = {
        create: contactPolicy.authenticated(),
        read: staff ? contactPolicy.any(staff, owner) : owner,
        list: staff
            ? contactPolicy.staffOrOwnList(options.staffRoles!, { ...options.roleOptions, ownerField })
            : contactPolicy.ownList(ownerField),
        ...(staff && ownerEditable
            ? { update: contactPolicy.any(staff, ownerEditable) }
            : staff
              ? { update: staff }
              : ownerEditable
                ? { update: ownerEditable }
                : {}),
        ...(staff ? { transition: staff } : {}),
    }

    const states = options.states ?? defineStates(['open', 'answered', 'closed'])
    const result = {
        fields: options.fields,
        states,
        schema: mergeUserSchema(options.onUserDelete, options.schema),
        access: mergeAccess(baseAccess, options.access),
        ...(options.idempotency !== undefined ? { idempotency: options.idempotency } : {}),
        ...(options.list !== undefined ? { list: options.list } : {}),
        ...(options.validate !== undefined ? { validate: options.validate } : {}),
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Contravariant hook context narrows identically per model.
        ...(options.hooks !== undefined ? { hooks: options.hooks as ContactModel['hooks'] } : {}),
        ...(options.rateLimitScope !== undefined ? { rateLimitScope: options.rateLimitScope } : {}),
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Conditional preset branches preserve F, S, I, L inference.
    return result as unknown as ReturnType<typeof userInquiry<F, S, I, L>>
}

export type TicketWorkflowOptions<
    F extends ContactFields = ContactFields,
    S extends ContactModel['states'] | undefined = undefined,
    I extends ContactModel['idempotency'] | undefined = undefined,
    L extends PresetListConfig<PresetListField<NoInfer<F>> | (string & {})> | undefined = undefined,
> = PresetSharedOptions<
    F,
    S,
    PresetDefinition<NoInfer<F>, PresetEffectiveStates<NoInfer<S>, DefaultTicketStates>>,
    L
> & {
    staffRoles: string | readonly string[]
    adminRoles?: string | readonly string[] | undefined
    roleOptions?: ContactStaffListPolicyOptions | undefined
    ownerField?: string | undefined
    onUserDelete?: UserDeleteAction | undefined
    transitions?:
        | Partial<
              Record<
                  keyof PresetEffectiveStates<NoInfer<S>, DefaultTicketStates> & string,
                  readonly (keyof PresetEffectiveStates<NoInfer<S>, DefaultTicketStates> & string)[]
              >
          >
        | undefined
    allowNoopTransition?: boolean | undefined
    idempotency?: I | undefined
    rateLimitScope?: ContactAnonymousScopeResolver | undefined
}

/** Preset for staff-triaged support workflows with optional transition map and admin-only delete. */
export function ticketWorkflow<
    const F extends ContactFields,
    const S extends ContactModel['states'] | undefined = undefined,
    const I extends ContactModel['idempotency'] | undefined = undefined,
    const L extends PresetListConfig<PresetListField<NoInfer<F>> | (string & {})> | undefined = undefined,
>(
    options: TicketWorkflowOptions<F, S, I, L>,
): {
    fields: F
    states: PresetEffectiveStates<S, DefaultTicketStates>
    schema: NonNullable<ContactModel['schema']>
    access: ContactModel['access']
    validate?: ContactModel['validate'] | undefined
    hooks?: ContactModel['hooks'] | undefined
    rateLimitScope?: ContactAnonymousScopeResolver | undefined
} & (IsPresetIdempotencyFalse<I> extends true ? { idempotency: false } : { idempotency?: I | undefined }) &
    (PresetHasList<L> extends true ? { list: L } : {}) {
    const ownerField = options.ownerField ?? options.roleOptions?.ownerField ?? 'userId'
    const staff = contactPolicy.role(options.staffRoles, options.roleOptions)
    const owner = contactPolicy.owner(ownerField)
    const states = options.states ?? defineStates(['open', 'in_progress', 'resolved', 'closed'])

    let transitionPolicy: ContactPolicy = staff
    if (options.transitions !== undefined) {
        for (const [from, targets] of Object.entries(options.transitions)) {
            if (!Object.hasOwn(states, from)) {
                throw new Error(`ticketWorkflow transition source state is not defined: ${from}`)
            }
            if (!Array.isArray(targets)) continue
            for (const target of targets) {
                if (!Object.hasOwn(states, target)) {
                    throw new Error(`ticketWorkflow transition target state is not defined: ${String(target)}`)
                }
            }
        }
        transitionPolicy = contactPolicy.all(
            staff,
            contactPolicy.transitionMap(
                options.transitions,
                options.allowNoopTransition !== undefined ? { allowNoop: options.allowNoopTransition } : undefined,
            ),
        )
    }

    const baseAccess: NonNullable<ContactModel['access']> = {
        create: contactPolicy.authenticated(),
        read: contactPolicy.any(staff, owner),
        list: contactPolicy.staffOrOwnList(options.staffRoles, { ...options.roleOptions, ownerField }),
        update: staff,
        transition: transitionPolicy,
        ...(options.adminRoles !== undefined
            ? { delete: contactPolicy.role(options.adminRoles, options.roleOptions) }
            : {}),
    }

    const result = {
        fields: options.fields,
        states,
        schema: mergeUserSchema(options.onUserDelete, options.schema),
        access: mergeAccess(baseAccess, options.access),
        ...(options.idempotency !== undefined ? { idempotency: options.idempotency } : {}),
        ...(options.list !== undefined ? { list: options.list } : {}),
        ...(options.validate !== undefined ? { validate: options.validate } : {}),
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Contravariant hook context narrows identically per model.
        ...(options.hooks !== undefined ? { hooks: options.hooks as ContactModel['hooks'] } : {}),
        ...(options.rateLimitScope !== undefined ? { rateLimitScope: options.rateLimitScope } : {}),
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Conditional preset branches preserve F, S, I, L inference.
    return result as unknown as ReturnType<typeof ticketWorkflow<F, S, I, L>>
}
