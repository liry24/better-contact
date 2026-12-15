/* oxlint-disable no-await-in-loop -- Short-circuit policy evaluation stops as soon as the outcome is determined. */
import type { FeedbackAccessContext, FeedbackListPolicy, FeedbackPolicy, FeedbackSession } from './types'

const emptyWhere: readonly [] = Object.freeze([])
export const allowAllScope: { readonly where: readonly [] } = Object.freeze({ where: emptyWhere })

export type FeedbackRolePolicyOptions = {
    roleField?: string | undefined
    commaSeparated?: boolean | undefined
}

export type FeedbackStaffListPolicyOptions = FeedbackRolePolicyOptions & {
    ownerField?: string | undefined
}

/** Builds a deduplicated `in` list-access scope, or `false` when empty (up to 100 unique values; larger lists fail with `403 FEEDBACK_SCOPE`). */
export function scopeIn<F extends string, const V extends string>(
    field: F,
    values: readonly V[],
): false | { where: [{ field: F; operator: 'in'; value: V[] }] }
export function scopeIn<F extends string, const V extends number>(
    field: F,
    values: readonly V[],
): false | { where: [{ field: F; operator: 'in'; value: V[] }] }
export function scopeIn<F extends string>(
    field: F,
    values: readonly string[] | readonly number[],
): false | { where: [{ field: F; operator: 'in'; value: string[] | number[] }] }
export function scopeIn<F extends string, V extends string | number>(
    field: F,
    values: readonly V[],
): false | { where: [{ field: F; operator: 'in'; value: V[] }] } {
    const unique = [...new Set(values)]
    if (!unique.length) return false
    return { where: [{ field, operator: 'in', value: unique }] }
}

function normalizeRoles(roles: string | readonly string[]): ReadonlySet<string> {
    const list = typeof roles === 'string' ? [roles] : roles
    if (!Array.isArray(list) || !list.length) {
        throw new Error('Feedback role policy requires at least one role')
    }
    const allowed = new Set<string>()
    for (const role of list) {
        if (typeof role !== 'string' || !role.trim()) {
            throw new Error('Feedback role policy requires non-empty string role names')
        }
        allowed.add(role.trim())
    }
    return allowed
}

function validateFieldName(field: string, name: string): string {
    if (typeof field !== 'string' || !field.trim()) {
        throw new Error(`Feedback ${name} requires a non-empty field name`)
    }
    return field
}

function hasAllowedRole(
    session: FeedbackSession,
    allowed: ReadonlySet<string>,
    options?: FeedbackRolePolicyOptions,
): boolean {
    if (!session) return false
    const roleField = options?.roleField ?? 'role'
    if (!Object.hasOwn(session.user, roleField)) return false
    const raw = session.user[roleField]
    if (typeof raw === 'string') {
        if (options?.commaSeparated === true) {
            return raw.split(',').some((part) => {
                const trimmed = part.trim()
                return trimmed.length > 0 && allowed.has(trimmed)
            })
        }
        return allowed.has(raw)
    }
    if (Array.isArray(raw)) {
        return raw.some((item) => typeof item === 'string' && allowed.has(item))
    }
    return false
}

export const feedbackPolicy = {
    anyone(): FeedbackPolicy {
        return () => true
    },

    authenticated(): FeedbackPolicy {
        return ({ session }) => session !== null
    },

    owner(ownerField = 'userId'): FeedbackPolicy {
        const field = validateFieldName(ownerField, 'owner')
        return ({ session, record }) => {
            if (!session || !record) return false
            if (!Object.hasOwn(record, field)) return false
            const ownerId = record[field]
            return typeof ownerId === 'string' && ownerId.length > 0 && ownerId === session.user.id
        }
    },

    ownList(ownerField = 'userId'): FeedbackListPolicy {
        const field = validateFieldName(ownerField, 'ownList')
        return ({ session }) =>
            session && typeof session.user.id === 'string' && session.user.id.length > 0
                ? { where: [{ field, value: session.user.id }] }
                : false
    },

    role(roles: string | readonly string[], options?: FeedbackRolePolicyOptions): FeedbackPolicy {
        const allowed = normalizeRoles(roles)
        if (options?.roleField !== undefined) validateFieldName(options.roleField, 'role field')
        return ({ session }) => hasAllowedRole(session, allowed, options)
    },

    roleList(roles: string | readonly string[], options?: FeedbackRolePolicyOptions): FeedbackListPolicy {
        const allowed = normalizeRoles(roles)
        if (options?.roleField !== undefined) validateFieldName(options.roleField, 'role field')
        return ({ session }) => (hasAllowedRole(session, allowed, options) ? allowAllScope : false)
    },

    staffOrOwnList(roles: string | readonly string[], options?: FeedbackStaffListPolicyOptions): FeedbackListPolicy {
        const allowed = normalizeRoles(roles)
        if (options?.roleField !== undefined) validateFieldName(options.roleField, 'role field')
        const ownerField = validateFieldName(options?.ownerField ?? 'userId', 'staffOrOwnList')
        return ({ session }) => {
            if (!session) return false
            if (hasAllowedRole(session, allowed, options)) return allowAllScope
            if (typeof session.user.id !== 'string' || !session.user.id.length) return false
            return { where: [{ field: ownerField, value: session.user.id }] }
        }
    },

    whenState<const S extends string>(states: S | readonly [S, ...S[]] | readonly S[]): FeedbackPolicy {
        const list = typeof states === 'string' ? [states] : states
        if (!Array.isArray(list) || !list.length) {
            throw new Error('Feedback whenState policy requires at least one state')
        }
        const allowed = new Set<string>()
        for (const state of list) {
            if (typeof state !== 'string' || !state.length) {
                throw new Error('Feedback whenState policy requires non-empty string states')
            }
            allowed.add(state)
        }
        return ({ record }) => record !== null && allowed.has(record.state)
    },

    transitionMap<const S extends string>(
        transitions: Partial<Record<S, readonly string[]>>,
        options?: { allowNoop?: boolean | undefined },
    ): FeedbackPolicy {
        if (transitions === null || typeof transitions !== 'object' || Array.isArray(transitions)) {
            throw new Error('Feedback transitionMap requires a state transition object')
        }
        const allowNoop = options?.allowNoop ?? false
        const allowed = new Map<string, ReadonlySet<string>>()
        for (const from of Object.keys(transitions)) {
            if (!Object.hasOwn(transitions, from)) continue
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Key is an own enumerable key of transitions.
            const targets = (transitions as Record<string, unknown>)[from]
            if (targets === undefined) continue
            if (!Array.isArray(targets)) {
                throw new Error(`Feedback transitionMap targets for "${from}" must be an array`)
            }
            const targetSet = new Set<string>()
            for (const target of targets) {
                if (typeof target !== 'string' || !target.length) {
                    throw new Error(`Feedback transitionMap targets for "${from}" must be non-empty strings`)
                }
                targetSet.add(target)
            }
            allowed.set(from, targetSet)
        }
        return ({ operation, record, targetState }) => {
            if (operation !== 'transition' || !record || !targetState) return false
            if (record.state === targetState && allowNoop) return true
            return allowed.get(record.state)?.has(targetState) ?? false
        }
    },

    all<C extends FeedbackAccessContext = FeedbackAccessContext>(
        ...policies: readonly [
            (context: C) => boolean | Promise<boolean>,
            ...((context: C) => boolean | Promise<boolean>)[],
        ]
    ): (context: C) => Promise<boolean> {
        if (!policies.length || policies.some((policy) => typeof policy !== 'function')) {
            throw new Error('Feedback all policy combinator requires at least one policy function')
        }
        return async (context) => {
            for (const policy of policies) {
                const allowed: unknown = await policy(context)
                if (allowed !== true) return false
            }
            return true
        }
    },

    any<C extends FeedbackAccessContext = FeedbackAccessContext>(
        ...policies: readonly [
            (context: C) => boolean | Promise<boolean>,
            ...((context: C) => boolean | Promise<boolean>)[],
        ]
    ): (context: C) => Promise<boolean> {
        if (!policies.length || policies.some((policy) => typeof policy !== 'function')) {
            throw new Error('Feedback any policy combinator requires at least one policy function')
        }
        return async (context) => {
            for (const policy of policies) {
                const allowed: unknown = await policy(context)
                if (allowed === true) return true
            }
            return false
        }
    },
}
