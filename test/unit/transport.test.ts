import { afterEach, expect, it, vi } from 'vite-plus/test'

import { isFeedbackRequest, parseFeedbackResponse } from '../../packages/better-feedback/src/client-response'
import { feedbackResponse } from '../../packages/better-feedback/src/response'
import { feedbackDateHeader, dateHeader, dateHeaderLimit } from '../../packages/better-feedback/src/wire'
const iso = '2026-10-05T01:02:03.123Z'
const metadata = (paths: unknown) => JSON.stringify({ v: 1, paths })

afterEach(() => {
    vi.unstubAllGlobals()
})

it('revives only explicit date paths and rejects every invalid path before mutation', () => {
    const body = JSON.stringify({ text: iso, nested: { dates: [iso, iso] } })
    expect(parseFeedbackResponse(body, metadata([['nested', 'dates', '0']]))).toEqual({
        text: iso,
        nested: { dates: [new Date(iso), iso] },
    })
    for (const header of [
        null,
        '',
        'bad',
        '{}',
        JSON.stringify({ v: 2, paths: [] }),
        metadata([['missing']]),
        metadata([
            ['nested', 'dates', '0'],
            ['nested', 'dates', '0'],
        ]),
        metadata([['nested', '*', 'missing']]),
        metadata([['__proto__', 'x']]),
        metadata([['constructor', 'prototype']]),
        metadata([['nested', 'dates', 0]]),
        metadata([['nested', 'dates', '01']]),
        metadata([Array.from({ length: 33 }, () => 'x')]),
        ' '.repeat(dateHeaderLimit + 1),
    ]) {
        expect(() => parseFeedbackResponse(body, header)).toThrow(/feedback date metadata/u)
    }
    for (const value of ['2026-10-05T01:02:03Z', '2026-02-31T01:02:03.123Z', 'not-a-date', 1, null]) {
        expect(() => parseFeedbackResponse(JSON.stringify({ value }), metadata([['value']]))).toThrow(
            /feedback date metadata/u,
        )
    }
    expect(() =>
        parseFeedbackResponse('{"__proto__":{"x":"2026-10-05T01:02:03.123Z"}}', metadata([['__proto__', 'x']])),
    ).toThrow(/feedback date metadata/u)
    expect(Object.hasOwn(Object.prototype, 'x')).toBe(false)
})

it('matches the exact feedback route family relative to the auth base path', () => {
    expect(
        isFeedbackRequest(
            'https://example.test/custom/auth/feedback/feedback/list',
            'https://example.test/custom/auth',
        ),
    ).toBe(true)
    expect(isFeedbackRequest('/custom/auth/feedback/create?x=1', '/custom/auth')).toBe(true)
    for (const url of [
        'https://elsewhere.test/custom/auth/feedback/create',
        'https://example.test/custom/auth/sign-in/email',
        'https://example.test/custom/auth/feedback/create/extra',
        'https://example.test/custom/auth/feedback/feedback/unknown',
        'https://example.test/custom/auth/feedback/maintain',
        'https://example.test/other/feedback/create',
    ])
        expect(isFeedbackRequest(url, 'https://example.test/custom/auth')).toBe(false)
})

it('keeps plain bodies/direct Dates and existing CORS exposure while describing actual nested and mixed Dates', () => {
    const responseHeaders = new Headers({ 'access-control-expose-headers': 'x-existing' })
    const context = {
        responseHeaders,
        setHeader: (name: string, value: string) => {
            responseHeaders.set(name, value)
        },
    }
    const original = {
        records: [
            { value: new Date(iso), nested: { 日時: new Date(iso) } },
            { value: iso, nested: { 日時: iso } },
        ],
    }
    expect(feedbackResponse(context, original)).toBe(original)
    expect(original.records[0]?.value).toBeInstanceOf(Date)
    expect(Object.hasOwn(original, 'toJSON')).toBe(false)
    expect(JSON.parse(JSON.stringify(original))).toEqual({
        records: [
            { value: iso, nested: { 日時: iso } },
            { value: iso, nested: { 日時: iso } },
        ],
    })
    expect(dateHeader).toBe('x-better-feedback-date-paths')
    expect(responseHeaders.get('access-control-expose-headers')).toBe('x-existing, x-better-feedback-date-paths')
    expect(parseFeedbackResponse(JSON.stringify(original), responseHeaders.get(dateHeader))).toEqual(original)
    const hiddenSerializer = Object.defineProperty({}, 'toJSON', { value: () => 'changed' })
    expect(() => feedbackResponse(context, { records: [hiddenSerializer] })).toThrow(/transport limits/u)
    expect(() => feedbackResponse(context, { records: [Array<string>(2)] })).toThrow(/transport limits/u)
    expect(() => feedbackResponse(context, { records: [{ '*': new Date(iso) }] })).toThrow(/transport limits/u)
})

it('coalesces wildcard array paths for large pages and rejects overlapping or invalid wildcard metadata', () => {
    const responseHeaders = new Headers()
    const context = {
        responseHeaders,
        setHeader: (name: string, value: string) => {
            responseHeaders.set(name, value)
        },
    }
    const page = {
        model: 'feedback',
        records: Array.from({ length: 100 }, (_, i) => ({
            id: `row_${i}`,
            createdAt: new Date(iso),
            updatedAt: new Date(iso),
            resolvedAt: i % 2 === 0 ? new Date(iso) : null,
            ...(i % 3 === 0 ? { extraAt: new Date(iso) } : {}),
            events: [{ at: new Date(iso) }, { at: new Date(iso) }],
        })),
        nextCursor: null,
        hasMore: false,
    }
    expect(feedbackResponse(context, page)).toBe(page)
    const header = responseHeaders.get(dateHeader)!
    expect(header.length).toBeLessThan(300)
    expect(JSON.parse(header)).toEqual({
        v: 1,
        paths: [
            ['records', '*', 'createdAt'],
            ['records', '*', 'updatedAt'],
            ['records', '*', 'resolvedAt'],
            ['records', '*', 'extraAt'],
            ['records', '*', 'events', '*', 'at'],
        ],
    })
    expect(parseFeedbackResponse(JSON.stringify(page), header)).toEqual(
        JSON.parse(JSON.stringify(page, (_k, v) => v)) && page,
    )
    const json = JSON.stringify(page)
    expect(() =>
        parseFeedbackResponse(
            json,
            metadata([
                ['records', '*', 'createdAt'],
                ['records', '0', 'createdAt'],
            ]),
        ),
    ).toThrow(/feedback date metadata/u)
    expect(() =>
        parseFeedbackResponse(JSON.stringify({ records: [] }), metadata([['records', '*', 'createdAt']])),
    ).toThrow(/feedback date metadata/u)
    expect(() =>
        parseFeedbackResponse(
            JSON.stringify({ records: [{ createdAt: null }] }),
            metadata([['records', '*', 'createdAt']]),
        ),
    ).toThrow(/feedback date metadata/u)
    expect(() =>
        parseFeedbackResponse(JSON.stringify({ records: { a: iso } }), metadata([['records', '*', 'a']])),
    ).toThrow(/feedback date metadata/u)
    expect(() =>
        parseFeedbackResponse(
            JSON.stringify({ records: [{ createdAt: iso }, { createdAt: 'not-a-date' }] }),
            metadata([['records', '*', 'createdAt']]),
        ),
    ).toThrow(/feedback date metadata/u)
})

it('bounds date metadata and preserves accepted identities for mutations and partial bulk output failures', () => {
    const responseHeaders = new Headers()
    const context = {
        responseHeaders,
        setHeader: (name: string, value: string) => {
            responseHeaders.set(name, value)
        },
    }
    const dates = Object.fromEntries(
        Array.from({ length: 200 }, (_, i) => [`field_${i}_${'x'.repeat(35)}`, new Date(iso)]),
    )
    const saved = {
        model: 'feedback',
        id: 'saved',
        revision: 1,
        accepted: true,
        record: dates,
        output: 'ok' as 'ok' | 'failed',
        changed: true,
    }
    expect(feedbackResponse(context, saved)).toEqual({ ...saved, record: null, output: 'failed' })
    expect(saved.record).toBe(dates)
    expect(responseHeaders.get(dateHeader)!.length).toBeLessThanOrEqual(dateHeaderLimit)
    expect(() => feedbackResponse(context, { model: 'feedback', records: [dates] })).toThrow(/transport limits/u)
    const bulk = {
        results: [
            { status: 'success', result: saved },
            { status: 'failed', id: 'missing', error: { code: 'FEEDBACK_NOT_FOUND', message: 'Unavailable' } },
            { status: 'success', result: { deleted: true } },
        ],
    }
    expect(feedbackResponse(context, bulk)).toEqual({
        results: [
            { status: 'success', result: { ...saved, record: null, output: 'failed' } },
            bulk.results[1],
            bulk.results[2],
        ],
    })
})

it('supports relative same-origin feedback routes when baseURL is omitted and 100-row list metadata', () => {
    expect(isFeedbackRequest('/api/auth/feedback/feedback/create', undefined)).toBe(true)
    expect(isFeedbackRequest('/feedback/create', '')).toBe(true)
    expect(isFeedbackRequest('//evil.test/api/auth/feedback/create', undefined)).toBe(false)
    expect(isFeedbackRequest('https://elsewhere.test/api/auth/feedback/create', undefined)).toBe(false)
    expect(isFeedbackRequest('/api/auth/sign-in/email', undefined)).toBe(false)
    const responseHeaders = new Headers()
    const context = {
        responseHeaders,
        setHeader: (name: string, value: string) => {
            responseHeaders.set(name, value)
        },
    }
    const page = {
        model: 'feedback',
        records: Array.from({ length: 100 }, (_, i) => ({
            id: `row_${i}`,
            createdAt: new Date(iso),
            updatedAt: new Date(iso),
        })),
        nextCursor: null,
        hasMore: false,
    }
    expect(feedbackResponse(context, page)).toBe(page)
    expect(responseHeaders.get(dateHeader)!.length).toBeLessThanOrEqual(dateHeaderLimit)
})

it('exports feedbackDateHeader, emits CORS diagnostics on missing headers, and handles SSR/custom baseURL edge cases', () => {
    expect(feedbackDateHeader).toBe('x-better-feedback-date-paths')
    expect(dateHeader).toBe(feedbackDateHeader)

    const body = JSON.stringify({ text: iso })
    expect(() => parseFeedbackResponse(body, null)).toThrow(
        'Missing feedback date metadata (x-better-feedback-date-paths). If calling cross-origin, ensure Access-Control-Expose-Headers includes x-better-feedback-date-paths.',
    )
    expect(() => parseFeedbackResponse(body, '')).toThrow(/Access-Control-Expose-Headers/u)
    expect(() => parseFeedbackResponse(body, 'not-json')).toThrow('Missing or invalid feedback date metadata')

    expect(() =>
        feedbackResponse({ responseHeaders: new Headers(), setHeader: () => {} }, { records: [Array(2)] }),
    ).toThrow(expect.objectContaining({ statusCode: 500, body: expect.objectContaining({ code: 'FEEDBACK_OUTPUT' }) }))

    // Root baseURL with trailing slash (`prefix === ''`) and custom basePath with trailing slash(es).
    expect(isFeedbackRequest('http://localhost:3000/feedback/create', 'http://localhost:3000/')).toBe(true)
    expect(isFeedbackRequest('http://localhost:3000/feedback/create//', 'http://localhost:3000///')).toBe(true)
    expect(
        isFeedbackRequest('http://localhost:3000/api/auth/feedback/list///', 'http://localhost:3000/api/auth///'),
    ).toBe(true)
    expect(isFeedbackRequest('/custom/auth/feedback/feedback/list/', '/custom/auth/')).toBe(true)
    expect(isFeedbackRequest('/custom/auth/feedback/feedback/list///', '/custom/auth//')).toBe(true)
    expect(isFeedbackRequest('/auth/feedback/create', undefined)).toBe(true)
    expect(isFeedbackRequest('/custom/feedback/list', '')).toBe(true)
    expect(isFeedbackRequest('/api/auth/feedback/feedback/create/', undefined)).toBe(true)
    expect(isFeedbackRequest('/api/auth/feedback/feedback/create//', undefined)).toBe(true)

    // SSR with relative baseURL matches relative requests and rejects external or mismatched origins.
    expect(isFeedbackRequest('/auth/feedback/feedback/list', '/auth')).toBe(true)
    expect(isFeedbackRequest('/api/auth/feedback/create', '/api/auth')).toBe(true)
    expect(isFeedbackRequest('http://localhost:3000/auth/feedback/feedback/list', '/auth')).toBe(false)
    expect(isFeedbackRequest('https://evil.example/api/auth/feedback/read', '/api/auth')).toBe(false)
    expect(isFeedbackRequest('https://evil.example/feedback/read', '/')).toBe(false)
    expect(isFeedbackRequest('https://evil.example/auth/feedback/read', ' http://localhost:3000/auth')).toBe(false)
    expect(isFeedbackRequest('//evil.test/auth/feedback/create', '/auth')).toBe(false)

    // Browser origin rejects cross-origin targets even with relative baseURL or omitted baseURL.
    vi.stubGlobal('location', { origin: 'https://app.example' })
    expect(isFeedbackRequest('/auth/feedback/feedback/list', '/auth')).toBe(true)
    expect(isFeedbackRequest('https://app.example/auth/feedback/feedback/list', '/auth')).toBe(true)
    expect(isFeedbackRequest('https://elsewhere.test/auth/feedback/feedback/list', '/auth')).toBe(false)
    expect(isFeedbackRequest('https://app.example/custom/feedback/create', undefined)).toBe(true)
    expect(isFeedbackRequest('https://elsewhere.test/custom/feedback/create', undefined)).toBe(false)
})
