import { expect, it } from 'vite-plus/test'

import { setup } from '../utils'

it('intersects allowlisted filters/search/count with permission scopes and orders ties with stable cursors', async () => {
    const app = await setup({
        models: {
            report: {
                idempotency: false as const,
                fields: {
                    text: { type: 'string' },
                    category: { type: 'string' },
                    priority: { type: 'number', input: false, defaultValue: 0 },
                    secret: { type: 'string', returned: false, defaultValue: 'hidden' },
                },
                states: { received: { default: true }, done: {} },
                list: {
                    filters: ['state', 'userId', 'category'],
                    orderBy: ['createdAt', 'priority', 'category'],
                    search: ['text'],
                    count: true,
                },
                access: {
                    create: () => true,
                    list: ({ session }) => (session ? { where: [{ field: 'userId', value: session.user.id }] } : false),
                },
            },
        },
    })
    try {
        const owner = await app.user(),
            other = await app.user()
        for (let index = 0; index < 9; index++) {
            const entry = await app.auth.api.createFeedback({
                headers: index === 8 ? other.headers : owner.headers,
                body: {
                    model: 'report',
                    data: { text: index === 7 ? 'other' : 'needle', category: index < 4 ? '日本語' : 'ไทย' },
                },
            })
            app.database
                .prepare('UPDATE feedback_report SET createdAt=?,priority=? WHERE id=?')
                .run(new Date(index < 5 ? 1000 : 2000).toISOString(), index % 3, entry.id)
        }
        const query = {
            model: 'report' as const,
            limit: 2,
            count: true,
            search: { field: 'text', term: 'needle' },
            filters: [{ field: 'state', value: 'received' }],
        }
        for (const field of ['createdAt', 'priority', 'category'])
            for (const direction of ['asc', 'desc'] as const) {
                const received: string[] = []
                let cursor: string | undefined
                do {
                    const page = await app.auth.api.listFeedback({
                        headers: owner.headers,
                        body: { ...query, orderBy: { field, direction }, ...(cursor ? { cursor } : {}) },
                    })
                    expect(page.count).toBe(7)
                    expect(page.hasMore).toBe(page.nextCursor !== null)
                    expect(page.nextCursor === null || /^[A-Za-z0-9_-]+$/u.test(page.nextCursor)).toBe(true)
                    received.push(...page.records.map((record) => record.id))
                    expect(page.records.every((record) => !('secret' in record))).toBe(true)
                    cursor = page.nextCursor ?? undefined
                } while (cursor)
                const expected = app.database
                    .prepare(
                        `SELECT id FROM feedback_report WHERE userId=? AND text='needle' ORDER BY ${field} ${direction},id ${direction}`,
                    )
                    .all(owner.id)
                    .map((row) => row.id)
                expect(received).toEqual(expected)
                expect(new Set(received).size).toBe(7)
            }
        const first = await app.auth.api.listFeedback({
            headers: owner.headers,
            body: { ...query, orderBy: { field: 'createdAt', direction: 'desc' } },
        })
        for (const headers of [other.headers, new Headers()]) {
            const response = await app.request(
                'list',
                { ...query, cursor: first.nextCursor, orderBy: { field: 'createdAt', direction: 'desc' } },
                headers,
            )
            expect(response.status).toBe(headers === other.headers ? 400 : 403)
        }
        expect(
            (
                await app.request(
                    'list',
                    { ...query, cursor: first.nextCursor, orderBy: { field: 'priority', direction: 'desc' } },
                    owner.headers,
                )
            ).status,
        ).toBe(400)
        const standardBase64Cursor = `${first.nextCursor}=`
        expect(
            (
                await app.request(
                    'list',
                    { ...query, cursor: standardBase64Cursor, orderBy: { field: 'createdAt', direction: 'desc' } },
                    owner.headers,
                )
            ).status,
        ).toBe(400)
        const hidden = await app.auth.api.listFeedback({
            headers: owner.headers,
            body: { model: 'report', count: true, filters: [{ field: 'userId', value: other.id }] },
        })
        expect(hidden).toMatchObject({ records: [], count: 0, nextCursor: null, hasMore: false })
        for (const body of [
            { ...query, filters: [{ field: 'secret', value: 'hidden' }] },
            { ...query, search: { field: 'secret', term: 'hidden' } },
            { ...query, search: { field: 'text', term: '%' } },
            { ...query, orderBy: { field: 'secret', direction: 'asc' } },
            { ...query, filters: [{ field: 'userId', value: other.id, connector: 'OR' }] },
        ])
            expect((await app.request('list', body, owner.headers)).status).toBe(400)
    } finally {
        app.close()
    }
})

it('keeps query capabilities opt-in and rejects unsafe configured fields', async () => {
    const app = await setup({
        models: {
            feedback: {
                idempotency: false as const,
                fields: { text: { type: 'string' } },
                states: { received: { default: true } },
                access: {
                    list: () => ({ where: [] }),
                },
            },
        },
    })
    try {
        for (const body of [
            { count: true },
            { filters: [{ field: 'state', value: 'received' }] },
            { orderBy: { field: 'createdAt', direction: 'desc' } },
            { search: { field: 'text', term: 'x' } },
        ])
            expect((await app.request('list', { model: 'feedback', ...body })).status).toBe(400)
    } finally {
        app.close()
    }
})

it('lists 100 uniquely timestamped rows on non-id sort without exceeding header or query bounds', async () => {
    const app = await setup({
        limits: { createsPerMinute: 200 },
        models: {
            feedback: {
                idempotency: false as const,
                fields: { text: { type: 'string' } },
                states: { received: { default: true } },
                list: { orderBy: ['createdAt'] },
                access: {
                    create: () => true,
                    list: () => ({ where: [] }),
                },
            },
        },
    })
    try {
        for (let i = 0; i < 100; i++) {
            const created = await app.auth.api.createFeedback({
                body: { model: 'feedback', data: { text: `item-${i}` } },
            })
            app.database
                .prepare('UPDATE feedback_feedback SET createdAt=? WHERE id=?')
                .run(new Date(1_700_000_000_000 + i * 1000).toISOString(), created.id)
        }
        const response = await app.request('list', {
            model: 'feedback',
            limit: 100,
            orderBy: { field: 'createdAt', direction: 'desc' },
        })
        expect(response.status).toBe(200)
        const dateHeaderValue = response.headers.get('x-better-feedback-date-paths')
        expect(dateHeaderValue).toBeTruthy()
        expect(dateHeaderValue!.length).toBeLessThan(200)
        expect(JSON.parse(dateHeaderValue!)).toEqual({
            v: 1,
            paths: [
                ['records', '*', 'createdAt'],
                ['records', '*', 'updatedAt'],
            ],
        })
        const page = (await response.json()) as {
            records: { text: string }[]
            hasMore: boolean
            nextCursor: string | null
        }
        expect(page.records).toHaveLength(100)
        expect(page.records[0]?.text).toBe('item-99')
        expect(page.records[99]?.text).toBe('item-0')
        expect(page.hasMore).toBe(false)
        expect(page.nextCursor).toBeNull()
    } finally {
        app.close()
    }
})

it('tie-breaks tied sort keys numerically across pages when generateId is serial', async () => {
    const app = await setup(
        {
            limits: { createsPerMinute: 100 },
            models: {
                feedback: {
                    idempotency: false as const,
                    fields: { text: { type: 'string' } },
                    states: { received: { default: true } },
                    list: { orderBy: ['createdAt'] },
                    access: {
                        create: () => true,
                        list: () => ({ where: [] }),
                    },
                },
            },
        },
        ':memory:',
        { database: { generateId: 'serial' } },
    )
    try {
        const ids: string[] = []
        for (let i = 0; i < 12; i += 1) {
            // oxlint-disable-next-line no-await-in-loop -- Preserve deterministic sequential serial IDs.
            const created = await app.auth.api.createFeedback({
                body: { model: 'feedback', data: { text: `serial-${i + 1}` } },
            })
            ids.push(created.id)
        }
        const tiedAt = new Date(1_700_000_000_000).toISOString()
        app.database.prepare('UPDATE feedback_feedback SET createdAt=?').run(tiedAt)
        const expectedAsc = ids.toSorted((a, b) => Number(a) - Number(b))
        expect(expectedAsc).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'])

        for (const direction of ['asc', 'desc'] as const) {
            const collected: string[] = []
            const hasMoreFlags: boolean[] = []
            let cursor: string | undefined
            do {
                // oxlint-disable-next-line no-await-in-loop -- Cursor pagination is inherently sequential.
                const page = await app.auth.api.listFeedback({
                    body: {
                        model: 'feedback',
                        limit: 4,
                        orderBy: { field: 'createdAt', direction },
                        ...(cursor ? { cursor } : {}),
                    },
                })
                collected.push(...page.records.map((record) => record.id))
                hasMoreFlags.push(page.hasMore)
                cursor = page.nextCursor ?? undefined
            } while (cursor)
            expect(hasMoreFlags).toEqual([true, true, false])
            expect(collected).toEqual(direction === 'asc' ? expectedAsc : expectedAsc.toReversed())
        }
    } finally {
        app.close()
    }
})
