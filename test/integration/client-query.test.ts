import { createAuthClient } from 'better-auth/client'
import { expect, it } from 'vite-plus/test'

import { contactClient } from '../../packages/better-contact/src/client'
import { contactQueryClient } from '../../packages/better-contact/src/client-query'
import { contactPolicy, defineStates, userReference } from '../../packages/better-contact/src/index'
import { setup } from '../utils'

const waitFor = async (predicate: () => boolean, timeoutMs = 2000) => {
    const start = Date.now()
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for reactive query state')
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
}

it('supports auth: optional and auth: required list queries, pagination, atomListeners, stale cancellation, and disposal', async () => {
    const app = await setup({
        models: {
            board: {
                idempotency: false,
                fields: {
                    title: { type: 'string' },
                    category: { type: 'string' },
                },
                states: defineStates(['open', 'archived']),
                list: {
                    filters: ['state', 'category'],
                    orderBy: ['createdAt'],
                    search: ['title'],
                    count: true,
                },
                access: {
                    create: contactPolicy.anyone(),
                    list: () => ({ where: [] }),
                    transition: contactPolicy.anyone(),
                },
            },
            inbox: {
                idempotency: false,
                schema: userReference('set null'),
                fields: { body: { type: 'string' } },
                states: defineStates(['unread', 'read']),
                list: {
                    filters: ['state'],
                    orderBy: ['createdAt'],
                    count: true,
                },
                access: {
                    create: contactPolicy.authenticated(),
                    list: contactPolicy.ownList(),
                    transition: contactPolicy.owner(),
                },
            },
        },
    })

    try {
        // Seed 3 board rows so pagination has 2 pages at limit=2.
        await app.auth.api.createContact({ body: { model: 'board', data: { title: 'first', category: 'bug' } } })
        await app.auth.api.createContact({ body: { model: 'board', data: { title: 'second', category: 'bug' } } })
        await app.auth.api.createContact({ body: { model: 'board', data: { title: 'third', category: 'idea' } } })

        // 1. auth: 'optional' works immediately when unauthenticated/anonymous.
        let listCalls = 0
        let delayFirst = false
        let releaseFirst!: () => void
        const firstGate = new Promise<void>((resolve) => {
            releaseFirst = resolve
        })

        const anonClient = createAuthClient({
            baseURL: 'http://localhost:3000',
            plugins: [contactClient<typeof app.auth>(), contactQueryClient<typeof app.auth>()],
            fetchOptions: {
                customFetchImpl: async (input, init) => {
                    const req = new Request(input, init)
                    if (new URL(req.url).pathname.endsWith('/contact/list')) {
                        listCalls++
                        if (delayFirst && listCalls === 1) {
                            await firstGate
                        }
                    }
                    return app.auth.handler(req)
                },
            },
        })

        const boardQuery = anonClient.contactQuery.createListQuery(
            'board',
            { limit: 2, count: true, orderBy: { field: 'createdAt', direction: 'asc' } },
            { auth: 'optional' },
        )
        const unsubBoard = boardQuery.list.listen(() => {})
        await waitFor(() => !boardQuery.list.get().isPending && boardQuery.list.get().data !== null)
        expect(boardQuery.list.get().data?.records).toHaveLength(2)
        expect(boardQuery.list.get().data?.hasMore).toBe(true)
        expect(boardQuery.list.get().data?.count).toBe(3)
        expect(boardQuery.list.get().data?.records[0]?.createdAt).toBeInstanceOf(Date)

        // nextPage and resetPage work cleanly; setQuery resets cursor unless explicitly supplied.
        await boardQuery.nextPage()
        expect(boardQuery.list.get().data?.records).toHaveLength(1)
        expect(boardQuery.list.get().data?.hasMore).toBe(false)

        await boardQuery.resetPage()
        expect(boardQuery.list.get().data?.records).toHaveLength(2)

        // Out-of-order stale response cancellation on rapid setQuery calls.
        listCalls = 0
        delayFirst = true
        const pSlow = boardQuery.setQuery({ filters: { category: 'bug' }, limit: 10 })
        const pFast = boardQuery.setQuery({ filters: { category: 'idea' }, limit: 10 })
        await pFast
        releaseFirst()
        await pSlow
        expect(boardQuery.list.get().data?.records.map((r) => r.category)).toEqual(['idea'])

        // Mutation via contactClient triggers atomListeners invalidation and refetches boardQuery.
        await anonClient.contact.board.create({ data: { title: 'fourth', category: 'idea' } })
        await waitFor(() => (boardQuery.list.get().data?.records.length ?? 0) === 2)
        expect(boardQuery.list.get().data?.records.map((r) => r.title)).toContain('fourth')

        boardQuery.dispose()
        unsubBoard()

        // 2. auth: 'required' waits for authenticated session before sending setQuery/refetch requests.
        const user = await app.user()
        await app.auth.api.createContact({
            headers: user.headers,
            body: { model: 'inbox', data: { body: 'secret message' } },
        })
        let authListRequests = 0
        const authClient = createAuthClient({
            baseURL: 'http://localhost:3000',
            plugins: [contactClient<typeof app.auth>(), contactQueryClient<typeof app.auth>()],
            fetchOptions: {
                headers: user.headers,
                customFetchImpl: (input, init) => {
                    const req = new Request(input, init)
                    if (new URL(req.url).pathname.endsWith('/contact/list')) {
                        authListRequests++
                    }
                    return app.auth.handler(req)
                },
            },
        })

        const inboxQuery = authClient.contactQuery.createListQuery('inbox', { count: true }, { auth: 'required' })
        const unsubInbox = inboxQuery.list.listen(() => {})

        // While session is null/pending, setQuery must NOT send an unauthenticated /contact/list request.
        await inboxQuery.setQuery({ filters: { state: 'unread' } })
        expect(authListRequests).toBe(0)

        // Once session becomes authenticated, listener fetches with the updated setQuery parameters!
        authClient.$store.atoms.session?.set({
            data: {
                user: {
                    id: user.id,
                    email: 'u@example.com',
                    name: 'U',
                    emailVerified: true,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
                session: {
                    id: 's1',
                    userId: user.id,
                    token: 't1',
                    expiresAt: new Date(Date.now() + 60_000),
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
            },
            error: null,
            isPending: false,
            isRefetching: false,
            refetch: async () => {},
        })
        await waitFor(() => authListRequests === 1 && !inboxQuery.list.get().isPending)
        expect(inboxQuery.list.get().data?.records).toHaveLength(1)
        expect(inboxQuery.list.get().data?.records[0]?.body).toBe('secret message')

        // Signing out clears data without errors.
        authClient.$store.atoms.session?.set({
            data: null,
            error: null,
            isPending: false,
            isRefetching: false,
            refetch: async () => {},
        })
        expect(inboxQuery.list.get().data).toBeNull()
        expect(inboxQuery.list.get().isPending).toBe(false)

        inboxQuery.dispose()
        unsubInbox()
    } finally {
        app.close()
    }
})
