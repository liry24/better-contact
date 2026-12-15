import { APIError } from 'better-auth'
import { expect, it, vi } from 'vite-plus/test'

import {
    allowAllScope,
    composeGuards,
    contactPolicy,
    defineStates,
    hmacAnonymousScope,
    mergeModelDefaults,
    publicForm,
    scopeIn,
    ticketWorkflow,
    turnstileGuard,
    userInquiry,
    userReference,
} from '../../packages/better-contact/src/index'
import type { ContactAccessContext, ContactSession } from '../../packages/better-contact/src/index'
import type { StoredRecord } from '../../packages/better-contact/src/types'

function makeSession(id: string, extra: Record<string, unknown> = {}): NonNullable<ContactSession> {
    return {
        user: {
            id,
            createdAt: new Date(),
            updatedAt: new Date(),
            email: `${id}@example.com`,
            emailVerified: true,
            name: id,
            ...extra,
        },
        session: {
            id: `sess_${id}`,
            createdAt: new Date(),
            updatedAt: new Date(),
            userId: id,
            expiresAt: new Date(Date.now() + 60_000),
            token: `tok_${id}`,
        },
    }
}

function makeRecord(overrides: Partial<StoredRecord> = {}): StoredRecord {
    return {
        id: 'rec_1',
        userId: 'user_1',
        state: 'open',
        revision: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...overrides,
    }
}

function makeCtx(overrides: Partial<ContactAccessContext> = {}): ContactAccessContext {
    return {
        model: 'ticket',
        operation: 'read',
        session: makeSession('user_1'),
        record: makeRecord(),
        changes: {},
        targetState: null,
        headers: new Headers(),
        ...overrides,
    }
}

it('validates defineStates, userReference, allowAllScope, and scopeIn', () => {
    expect(defineStates(['open', 'in_progress', 'closed'])).toEqual({
        open: { default: true },
        in_progress: {},
        closed: {},
    })
    expect(() => defineStates([] as unknown as ['a'])).toThrow(/at least one/u)
    expect(() => defineStates(['open', 'open'])).toThrow(/Duplicate/u)
    expect(() => defineStates([''])).toThrow(/non-empty/u)
    expect(() => defineStates(['__proto__', 'open'])).toThrow(/Unsafe contact state/u)
    expect(() => defineStates(['constructor'])).toThrow(/Unsafe contact state/u)
    expect(() => defineStates(['prototype'])).toThrow(/Unsafe contact state/u)
    expect(() => defineStates(['123'])).toThrow(/Unsafe contact state/u)
    expect(() => defineStates(['state'])).toThrow(/Unsafe contact state/u)
    expect(Object.prototype).not.toHaveProperty('default')

    expect(userReference()).toEqual({
        fields: { userId: { references: { model: 'user', field: 'id', onDelete: 'set null' } } },
    })
    expect(userReference('cascade')).toEqual({
        fields: { userId: { references: { model: 'user', field: 'id', onDelete: 'cascade' } } },
    })
    expect(() => userReference('invalid' as 'set null')).toThrow(/onDelete/u)

    expect(allowAllScope).toEqual({ where: [] })
    expect(Object.isFrozen(allowAllScope)).toBe(true)
    expect(Object.isFrozen(allowAllScope.where)).toBe(true)

    expect(scopeIn('id', [])).toBe(false)
    expect(scopeIn('id', ['a', 'b', 'a'])).toEqual({
        where: [{ field: 'id', operator: 'in', value: ['a', 'b'] }],
    })
    expect(scopeIn('score', [1, 2, 1])).toEqual({
        where: [{ field: 'score', operator: 'in', value: [1, 2] }],
    })
})

it('evaluates contactPolicy helpers, role parsing, transitionMap safety, and async short-circuit combinators', async () => {
    expect(contactPolicy.anyone()(makeCtx({ session: null }))).toBe(true)
    expect(contactPolicy.authenticated()(makeCtx({ session: null }))).toBe(false)
    expect(contactPolicy.authenticated()(makeCtx())).toBe(true)

    const isOwner = contactPolicy.owner()
    expect(isOwner(makeCtx({ session: null }))).toBe(false)
    expect(isOwner(makeCtx({ record: null }))).toBe(false)
    expect(isOwner(makeCtx({ record: makeRecord({ userId: null }) }))).toBe(false)
    expect(isOwner(makeCtx({ session: makeSession('other') }))).toBe(false)
    expect(isOwner(makeCtx())).toBe(true)
    expect(contactPolicy.owner('toString')(makeCtx())).toBe(false)

    expect(contactPolicy.ownList()(makeCtx({ session: null }))).toBe(false)
    expect(contactPolicy.ownList()(makeCtx({ session: makeSession('') }))).toBe(false)
    expect(contactPolicy.ownList()(makeCtx())).toEqual({ where: [{ field: 'userId', value: 'user_1' }] })

    const staffRole = contactPolicy.role(['moderator', 'admin'])
    const staffCommaRole = contactPolicy.role(['moderator', 'admin'], { commaSeparated: true })
    expect(staffRole(makeCtx({ session: null }))).toBe(false)
    expect(staffRole(makeCtx({ session: makeSession('u1', { role: 'user' }) }))).toBe(false)
    expect(staffRole(makeCtx({ session: makeSession('u1', { role: 'user, moderator' }) }))).toBe(false)
    expect(staffCommaRole(makeCtx({ session: makeSession('u1', { role: 'user, moderator' }) }))).toBe(true)
    expect(staffRole(makeCtx({ session: makeSession('u1', { role: ['admin'] }) }))).toBe(true)
    expect(
        contactPolicy.role('moderator', { roleField: 'roles' })(
            makeCtx({ session: makeSession('u1', { roles: 'user, moderator' }) }),
        ),
    ).toBe(false)
    expect(
        contactPolicy.role('moderator', { roleField: 'roles', commaSeparated: true })(
            makeCtx({ session: makeSession('u1', { roles: 'user, moderator' }) }),
        ),
    ).toBe(true)
    expect(() => contactPolicy.role([])).toThrow(/at least one role/u)
    expect(() => contactPolicy.role('admin', { roleField: '   ' })).toThrow(/role field/u)
    expect(() => contactPolicy.roleList('admin', { roleField: '   ' })).toThrow(/role field/u)
    expect(() => contactPolicy.staffOrOwnList('admin', { roleField: '   ' })).toThrow(/role field/u)

    expect(contactPolicy.roleList('admin')(makeCtx({ session: makeSession('u1', { role: 'user, admin' }) }))).toBe(
        false,
    )
    expect(
        contactPolicy.roleList('admin', { commaSeparated: true })(
            makeCtx({ session: makeSession('u1', { role: 'user, admin' }) }),
        ),
    ).toBe(allowAllScope)
    expect(contactPolicy.roleList('admin')(makeCtx({ session: makeSession('u1', { role: 'admin' }) }))).toBe(
        allowAllScope,
    )

    const staffOrOwn = contactPolicy.staffOrOwnList(['support'])
    expect(staffOrOwn(makeCtx({ session: null }))).toBe(false)
    expect(staffOrOwn(makeCtx({ session: makeSession('', { role: 'user' }) }))).toBe(false)
    expect(staffOrOwn(makeCtx({ session: makeSession('u1', { role: 'user, support' }) }))).toEqual({
        where: [{ field: 'userId', value: 'u1' }],
    })
    expect(
        contactPolicy.staffOrOwnList(['support'], { commaSeparated: true })(
            makeCtx({ session: makeSession('u1', { role: 'user, support' }) }),
        ),
    ).toBe(allowAllScope)
    expect(staffOrOwn(makeCtx({ session: makeSession('u1', { role: 'support' }) }))).toBe(allowAllScope)
    expect(staffOrOwn(makeCtx({ session: makeSession('u1', { role: 'user' }) }))).toEqual({
        where: [{ field: 'userId', value: 'u1' }],
    })

    const inOpen = contactPolicy.whenState(['open', 'reopened'])
    expect(inOpen(makeCtx({ record: null }))).toBe(false)
    expect(inOpen(makeCtx({ record: makeRecord({ state: 'open' }) }))).toBe(true)
    expect(inOpen(makeCtx({ record: makeRecord({ state: 'closed' }) }))).toBe(false)

    const transitions = contactPolicy.transitionMap({ open: ['in_progress'], in_progress: ['closed'] })
    expect(
        transitions(
            makeCtx({ operation: 'transition', record: makeRecord({ state: 'open' }), targetState: 'in_progress' }),
        ),
    ).toBe(true)
    expect(
        transitions(makeCtx({ operation: 'transition', record: makeRecord({ state: 'open' }), targetState: 'closed' })),
    ).toBe(false)
    expect(
        transitions(makeCtx({ operation: 'transition', record: makeRecord({ state: 'open' }), targetState: 'open' })),
    ).toBe(false)
    expect(
        transitions(
            makeCtx({ operation: 'transition', record: makeRecord({ state: 'constructor' }), targetState: 'toString' }),
        ),
    ).toBe(false)
    expect(
        transitions(
            makeCtx({ operation: 'update', record: makeRecord({ state: 'open' }), targetState: 'in_progress' }),
        ),
    ).toBe(false)

    const noopTransitions = contactPolicy.transitionMap({ open: ['in_progress'] }, { allowNoop: true })
    expect(
        noopTransitions(
            makeCtx({ operation: 'transition', record: makeRecord({ state: 'open' }), targetState: 'open' }),
        ),
    ).toBe(true)

    expect(() => (contactPolicy.all as (...args: unknown[]) => unknown)()).toThrow(/at least one policy function/u)
    expect(() => (contactPolicy.any as (...args: unknown[]) => unknown)()).toThrow(/at least one policy function/u)
    expect(() => (contactPolicy.all as (...args: unknown[]) => unknown)('bad')).toThrow(/at least one policy function/u)
    expect(() => (contactPolicy.any as (...args: unknown[]) => unknown)('bad')).toThrow(/at least one policy function/u)

    const secondAll = vi.fn<() => boolean>(() => true)
    expect(await contactPolicy.all(() => false, secondAll)(makeCtx())).toBe(false)
    expect(secondAll).not.toHaveBeenCalled()
    expect(await contactPolicy.all(async () => true, secondAll)(makeCtx())).toBe(true)
    expect(secondAll).toHaveBeenCalledTimes(1)

    const secondAny = vi.fn<() => boolean>(() => false)
    expect(await contactPolicy.any(() => true, secondAny)(makeCtx())).toBe(true)
    expect(secondAny).not.toHaveBeenCalled()
    expect(await contactPolicy.any(async () => false, secondAny)(makeCtx())).toBe(false)
    expect(secondAny).toHaveBeenCalledTimes(1)
})

it('validates and executes hmacAnonymousScope, turnstileGuard, and composeGuards', async () => {
    expect(() => hmacAnonymousScope({ secret: 'short', ipHeader: 'x-ip' })).toThrow(/16 bytes/u)
    expect(() => hmacAnonymousScope({ secret: '0123456789abcdef' })).toThrow(/extract, cookie, or ipHeader/u)

    const secret = '0123456789abcdef0123456789abcdef'
    const scope = hmacAnonymousScope({
        secret,
        extract: ({ headers }) => headers.get('x-verified'),
        cookie: 'visitor',
        ipHeader: 'x-forwarded-for',
        includeUserAgent: true,
    })
    expect(await scope({ model: 'feedback', headers: new Headers() })).toBeNull()

    const fromIp = await scope({
        model: 'feedback',
        headers: new Headers({ 'x-forwarded-for': '203.0.113.10, 10.0.0.1', 'user-agent': 'vitest' }),
    })
    expect(fromIp).toMatch(/^[0-9a-f]{64}$/u)

    const fromCookie = await scope({
        model: 'feedback',
        headers: new Headers({
            cookie: 'other=1; visitor=cookie-id',
            'x-forwarded-for': '203.0.113.10',
            'user-agent': 'vitest',
        }),
    })
    expect(fromCookie).not.toBe(fromIp)

    const fromExtract = await scope({
        model: 'feedback',
        headers: new Headers({
            'x-verified': 'verified-id',
            cookie: 'visitor=cookie-id',
            'user-agent': 'vitest',
        }),
    })
    expect(fromExtract).not.toBe(fromCookie)

    const fromExtractSameRaw = await scope({
        model: 'feedback',
        headers: new Headers({
            'x-verified': 'cookie-id',
            'user-agent': 'vitest',
        }),
    })
    expect(fromExtractSameRaw).not.toBe(fromCookie)

    const cookieSpoofingIp = await scope({
        model: 'feedback',
        headers: new Headers({
            cookie: 'visitor=203.0.113.10',
            'user-agent': 'vitest',
        }),
    })
    expect(cookieSpoofingIp).not.toBe(fromIp)

    const differentModel = await scope({
        model: 'inquiry',
        headers: new Headers({ 'x-verified': 'verified-id', 'user-agent': 'vitest' }),
    })
    expect(differentModel).not.toBe(fromExtract)

    expect(() => turnstileGuard({ secret: '' })).toThrow(/secret/u)
    expect(() => turnstileGuard({ secret: 'ts-secret', timeoutMs: 0 })).toThrow(/timeoutMs/u)
    expect(() => turnstileGuard({ secret: 'ts-secret', maxTokenLength: 0 })).toThrow(/maxTokenLength/u)
    expect(() => turnstileGuard({ secret: 'ts-secret', maxTokenLength: 1.5 })).toThrow(/maxTokenLength/u)
    expect(() => turnstileGuard({ secret: 'ts-secret', ipHeader: '  ' })).toThrow(/ipHeader/u)

    const fetchMock = vi.fn<typeof fetch>()
    const guard = turnstileGuard({
        secret: 'ts-secret',
        ipHeader: 'x-forwarded-for',
        skipAuthenticated: true,
        timeoutMs: 25,
        fetch: fetchMock,
    })

    // Authenticated callers skip when skipAuthenticated is true.
    await expect(guard(makeCtx({ operation: 'create' }))).resolves.toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()

    // Missing or oversized token fails closed without calling fetch.
    await expect(guard(makeCtx({ operation: 'create', session: null }))).rejects.toMatchObject({
        statusCode: 403,
        body: { code: 'CONTACT_TURNSTILE' },
    })
    await expect(
        guard(
            makeCtx({
                operation: 'create',
                session: null,
                headers: new Headers({ 'x-turnstile-token': 'x'.repeat(2049) }),
            }),
        ),
    ).rejects.toMatchObject({
        statusCode: 403,
        body: { code: 'CONTACT_TURNSTILE' },
    })
    expect(fetchMock).not.toHaveBeenCalled()

    // HTTP failure and success: false fail closed.
    fetchMock.mockResolvedValueOnce(new Response('bad', { status: 502 }))
    await expect(
        guard(makeCtx({ operation: 'create', session: null, headers: new Headers({ 'x-turnstile-token': 'tok' }) })),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: 'CONTACT_TURNSTILE' } })

    fetchMock.mockResolvedValueOnce(Response.json({ success: false }))
    await expect(
        guard(makeCtx({ operation: 'create', session: null, headers: new Headers({ 'x-turnstile-token': 'tok' }) })),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: 'CONTACT_TURNSTILE' } })

    // Timeout / abort fails closed.
    fetchMock.mockImplementationOnce(
        (_input, init) =>
            new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
            }),
    )
    await expect(
        guard(makeCtx({ operation: 'create', session: null, headers: new Headers({ 'x-turnstile-token': 'tok' }) })),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: 'CONTACT_TURNSTILE' } })

    // Success resolves and forwards remoteip when ipHeader is present.
    fetchMock.mockResolvedValueOnce(Response.json({ success: true }))
    await expect(
        guard(
            makeCtx({
                operation: 'create',
                session: null,
                headers: new Headers({ 'x-turnstile-token': 'tok', 'x-forwarded-for': '203.0.113.5, 10.0.0.1' }),
            }),
        ),
    ).resolves.toBeUndefined()
    const verifyBody = fetchMock.mock.calls.at(-1)?.[1]?.body
    expect(verifyBody).toBeInstanceOf(URLSearchParams)
    expect((verifyBody as URLSearchParams).get('remoteip')).toBe('203.0.113.5')

    const calls: string[] = []
    const composed = composeGuards(
        undefined,
        () => {
            calls.push('first')
        },
        () => {
            throw new APIError('TOO_MANY_REQUESTS', { code: 'STOP', message: 'stop' })
        },
        () => {
            calls.push('third')
        },
    )
    await expect(composed(makeCtx())).rejects.toMatchObject({ body: { code: 'STOP' } })
    expect(calls).toEqual(['first'])
})

it('validates publicForm, userInquiry, and ticketWorkflow preset options', () => {
    expect(() => publicForm({ fields: { msg: { type: 'string' } } } as never)).toThrow(
        /either anonymousScope or idempotency: false/u,
    )
    expect(() =>
        publicForm({
            fields: { msg: { type: 'string' } },
            idempotency: false,
            anonymousScope: () => 'v1',
        } as never),
    ).toThrow(/cannot combine/u)

    const unkeyedForm = publicForm({
        fields: { msg: { type: 'string' } },
        idempotency: false,
        rateLimitScope: () => 'rate-1',
    })
    expect(unkeyedForm.idempotency).toBe(false)
    expect(unkeyedForm.states).toEqual({ received: { default: true } })

    const inquiry = userInquiry({
        fields: { question: { type: 'string' } },
        staffRoles: ['support'],
        editableInStates: ['open'],
        schema: { fields: { userId: { fieldName: 'author_id' } } },
    })
    expect(inquiry.states).toEqual({ open: { default: true }, answered: {}, closed: {} })
    expect(inquiry.schema.fields?.userId).toEqual({
        fieldName: 'author_id',
        references: { model: 'user', field: 'id', onDelete: 'set null' },
    })
    expect(inquiry.list).toEqual({ filters: ['state'], orderBy: ['createdAt', 'updatedAt'], count: true })

    expect(() =>
        userInquiry({
            fields: { question: { type: 'string' } },
            editableInStates: ['missing_state'] as unknown as ['open'],
        }),
    ).toThrow(/not defined/u)

    const tktDefault = ticketWorkflow({
        staffRoles: ['support'],
        fields: { title: { type: 'string' } },
    })
    expect(tktDefault.list).toEqual({ filters: ['state', 'userId'], orderBy: ['createdAt', 'updatedAt'], count: true })

    const mergedPresets = mergeModelDefaults(
        {
            access: {
                create: contactPolicy.anyone(),
                read: contactPolicy.anyone(),
                list: () => allowAllScope,
                update: contactPolicy.anyone(),
                transition: contactPolicy.anyone(),
                delete: contactPolicy.anyone(),
            },
        },
        {
            pub: unkeyedForm,
            inq: userInquiry({ fields: { q: { type: 'string' } } }),
            tkt: tktDefault,
        },
    )
    expect(mergedPresets.pub.access?.read?.(makeCtx())).toBe(false)
    expect(mergedPresets.pub.access?.list?.(makeCtx())).toBe(false)
    expect(mergedPresets.pub.access?.update?.(makeCtx())).toBe(false)
    expect(mergedPresets.pub.access?.transition?.(makeCtx())).toBe(false)
    expect(mergedPresets.pub.access?.delete?.(makeCtx())).toBe(false)
    expect(mergedPresets.inq.access?.update?.(makeCtx())).toBe(false)
    expect(mergedPresets.inq.access?.transition?.(makeCtx())).toBe(false)
    expect(mergedPresets.inq.access?.delete?.(makeCtx())).toBe(false)
    expect(mergedPresets.tkt.access?.delete?.(makeCtx())).toBe(false)

    expect(() =>
        ticketWorkflow({
            staffRoles: [],
            fields: { title: { type: 'string' } },
        }),
    ).toThrow(/at least one role/u)

    expect(() =>
        ticketWorkflow({
            staffRoles: ['support'],
            fields: { title: { type: 'string' } },
            transitions: { open: ['missing_state'] as unknown as ['resolved'] },
        }),
    ).toThrow(/not defined/u)
})
