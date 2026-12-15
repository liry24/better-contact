import { expect, it } from 'vite-plus/test'

import { buildFeedbackListQuery } from '../../packages/better-feedback/src/client-helpers'
import { compareUtf8 } from '../../packages/better-feedback/src/list'

const encoder = new TextEncoder()

function referenceCompareUtf8(a: string, b: string): number {
    const left = encoder.encode(a)
    const right = encoder.encode(b)
    const len = Math.min(left.length, right.length)
    for (let i = 0; i < len; i++) {
        if (left[i] !== right[i]) return left[i]! - right[i]!
    }
    return left.length - right.length
}

it('compareUtf8 matches UTF-8 byte order across ASCII, BMP, high BMP, and astral surrogate pairs', () => {
    const samples = [
        '',
        'a',
        'ab',
        'b',
        '\u007f',
        '\u0080',
        '\u07ff',
        '\u0800',
        '日本語',
        'ไทย',
        '\ud7ff',
        '\ud800',
        'a\ud800',
        '\ud83d\ude00',
        'a\ud83d\ude00b',
        'a\ud83d\ude01b',
        '\ue000',
        '\uff00',
        '\uffff',
    ]
    for (const left of samples) {
        for (const right of samples) {
            expect(Math.sign(compareUtf8(left, right))).toBe(Math.sign(referenceCompareUtf8(left, right)))
        }
    }
})

it('buildFeedbackListQuery normalizes flat filter maps, wildcard search terms, cursors, and undefined keys', () => {
    expect(buildFeedbackListQuery()).toEqual({})
    expect(
        buildFeedbackListQuery({
            cursor: '   ',
            search: { field: 'message', term: ' %_\\ ' },
            filters: { status: undefined, emptyArr: [] },
        }),
    ).toEqual({})

    const built = buildFeedbackListQuery({
        cursor: '  cursor_123  ',
        limit: 25,
        count: true,
        orderBy: { field: 'createdAt', direction: 'desc' },
        search: { field: 'message', term: '  hello_%world\\  ' },
        filters: {
            state: 'open',
            category: ['bug', 'idea'],
            userId: null,
            ignored: undefined,
        },
    })

    expect(built).toEqual({
        cursor: 'cursor_123',
        limit: 25,
        count: true,
        orderBy: { field: 'createdAt', direction: 'desc' },
        search: { field: 'message', term: 'helloworld' },
        filters: [
            { field: 'state', value: 'open' },
            { field: 'category', operator: 'in', value: ['bug', 'idea'] },
            { field: 'userId', value: null },
        ],
    })
    expect(Object.values(built).every((value) => value !== undefined)).toBe(true)

    expect(
        buildFeedbackListQuery({
            filters: [
                { field: 'state', operator: undefined, value: 'open' },
                { field: 'score', operator: 'gte', value: 3 },
                { field: 'state', operator: 'in', value: [] },
                { field: 'score', operator: 'eq', value: Number.NaN },
                { field: 'createdAt', operator: 'gte', value: new Date('invalid') },
                { field: 'score', operator: 'in', value: [1, Number.NaN] },
            ],
        }),
    ).toEqual({
        filters: [
            { field: 'state', value: 'open' },
            { field: 'score', operator: 'gte', value: 3 },
        ],
    })

    expect(
        buildFeedbackListQuery({
            filters: {
                nanScore: Number.NaN,
                infScore: Number.POSITIVE_INFINITY,
                badDate: new Date('invalid'),
                badArr: [1, Number.NaN],
                valid: 'ok',
            },
        }),
    ).toEqual({
        filters: [{ field: 'valid', value: 'ok' }],
    })
})
