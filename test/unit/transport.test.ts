import { afterEach, expect, it, vi } from 'vite-plus/test'

import { isContactRequest, parseContactResponse } from '../../packages/better-contact/src/client-response'
import { contactResponse } from '../../packages/better-contact/src/response'
import { contactDateHeader, dateHeader, dateHeaderLimit } from '../../packages/better-contact/src/wire'
const iso = '2026-10-05T01:02:03.123Z'
const metadata = (paths: unknown) => JSON.stringify({ v: 1, paths })

afterEach(() => {
    vi.unstubAllGlobals()
})

it('revives only explicit date paths and rejects every invalid path before mutation', () => {
    const body = JSON.stringify({ text: iso, nested: { dates: [iso, iso] } })
    expect(parseContactResponse(body, metadata([['nested', 'dates', '0']]))).toEqual({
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
        expect(() => parseContactResponse(body, header)).toThrow(/contact date metadata/u)
    }
    for (const value of ['2026-10-05T01:02:03Z', '2026-02-31T01:02:03.123Z', 'not-a-date', 1, null]) {
        expect(() => parseContactResponse(JSON.stringify({ value }), metadata([['value']]))).toThrow(
            /contact date metadata/u,
        )
    }
    expect(() =>
        parseContactResponse('{"__proto__":{"x":"2026-10-05T01:02:03.123Z"}}', metadata([['__proto__', 'x']])),
    ).toThrow(/contact date metadata/u)
    expect(Object.hasOwn(Object.prototype, 'x')).toBe(false)
})

it('matches the exact contact route family relative to the auth base path', () => {
    expect(
        isContactRequest('https://example.test/custom/auth/contact/feedback/list', 'https://example.test/custom/auth'),
    ).toBe(true)
    expect(isContactRequest('/custom/auth/contact/create?x=1', '/custom/auth')).toBe(true)
    for (const url of [
        'https://elsewhere.test/custom/auth/contact/create',
        'https://example.test/custom/auth/sign-in/email',
        'https://example.test/custom/auth/contact/create/extra',
        'https://example.test/custom/auth/contact/feedback/unknown',
        'https://example.test/custom/auth/contact/maintain',
        'https://example.test/other/contact/create',
    ])
        expect(isContactRequest(url, 'https://example.test/custom/auth')).toBe(false)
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
    expect(contactResponse(context, original)).toBe(original)
    expect(original.records[0]?.value).toBeInstanceOf(Date)
    expect(Object.hasOwn(original, 'toJSON')).toBe(false)
    expect(JSON.parse(JSON.stringify(original))).toEqual({
        records: [
            { value: iso, nested: { 日時: iso } },
            { value: iso, nested: { 日時: iso } },
        ],
    })
    expect(dateHeader).toBe('x-better-contact-date-paths')
    expect(responseHeaders.get('access-control-expose-headers')).toBe('x-existing, x-better-contact-date-paths')
    expect(parseContactResponse(JSON.stringify(original), responseHeaders.get(dateHeader))).toEqual(original)
    const hiddenSerializer = Object.defineProperty({}, 'toJSON', { value: () => 'changed' })
    expect(() => contactResponse(context, { records: [hiddenSerializer] })).toThrow(/transport limits/u)
    expect(() => contactResponse(context, { records: [Array<string>(2)] })).toThrow(/transport limits/u)
    expect(() => contactResponse(context, { records: [{ '*': new Date(iso) }] })).toThrow(/transport limits/u)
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
    expect(contactResponse(context, page)).toBe(page)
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
    expect(parseContactResponse(JSON.stringify(page), header)).toEqual(
        JSON.parse(JSON.stringify(page, (_k, v) => v)) && page,
    )
    const json = JSON.stringify(page)
    expect(() =>
        parseContactResponse(
            json,
            metadata([
                ['records', '*', 'createdAt'],
                ['records', '0', 'createdAt'],
            ]),
        ),
    ).toThrow(/contact date metadata/u)
    expect(() =>
        parseContactResponse(JSON.stringify({ records: [] }), metadata([['records', '*', 'createdAt']])),
    ).toThrow(/contact date metadata/u)
    expect(() =>
        parseContactResponse(
            JSON.stringify({ records: [{ createdAt: null }] }),
            metadata([['records', '*', 'createdAt']]),
        ),
    ).toThrow(/contact date metadata/u)
    expect(() =>
        parseContactResponse(JSON.stringify({ records: { a: iso } }), metadata([['records', '*', 'a']])),
    ).toThrow(/contact date metadata/u)
    expect(() =>
        parseContactResponse(
            JSON.stringify({ records: [{ createdAt: iso }, { createdAt: 'not-a-date' }] }),
            metadata([['records', '*', 'createdAt']]),
        ),
    ).toThrow(/contact date metadata/u)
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
    expect(contactResponse(context, saved)).toEqual({ ...saved, record: null, output: 'failed' })
    expect(saved.record).toBe(dates)
    expect(responseHeaders.get(dateHeader)!.length).toBeLessThanOrEqual(dateHeaderLimit)
    expect(() => contactResponse(context, { model: 'feedback', records: [dates] })).toThrow(/transport limits/u)
    const bulk = {
        results: [
            { status: 'success', result: saved },
            { status: 'failed', id: 'missing', error: { code: 'CONTACT_NOT_FOUND', message: 'Unavailable' } },
            { status: 'success', result: { deleted: true } },
        ],
    }
    expect(contactResponse(context, bulk)).toEqual({
        results: [
            { status: 'success', result: { ...saved, record: null, output: 'failed' } },
            bulk.results[1],
            bulk.results[2],
        ],
    })
})

it('supports relative same-origin contact routes when baseURL is omitted and 100-row list metadata', () => {
    expect(isContactRequest('/api/auth/contact/feedback/create', undefined)).toBe(true)
    expect(isContactRequest('/contact/create', '')).toBe(true)
    expect(isContactRequest('//evil.test/api/auth/contact/create', undefined)).toBe(false)
    expect(isContactRequest('https://elsewhere.test/api/auth/contact/create', undefined)).toBe(false)
    expect(isContactRequest('/api/auth/sign-in/email', undefined)).toBe(false)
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
    expect(contactResponse(context, page)).toBe(page)
    expect(responseHeaders.get(dateHeader)!.length).toBeLessThanOrEqual(dateHeaderLimit)
})

it('exports contactDateHeader, emits CORS diagnostics on missing headers, and handles SSR/custom baseURL edge cases', () => {
    expect(contactDateHeader).toBe('x-better-contact-date-paths')
    expect(dateHeader).toBe(contactDateHeader)

    const body = JSON.stringify({ text: iso })
    expect(() => parseContactResponse(body, null)).toThrow(
        'Missing contact date metadata (x-better-contact-date-paths). If calling cross-origin, ensure Access-Control-Expose-Headers includes x-better-contact-date-paths.',
    )
    expect(() => parseContactResponse(body, '')).toThrow(/Access-Control-Expose-Headers/u)
    expect(() => parseContactResponse(body, 'not-json')).toThrow('Missing or invalid contact date metadata')

    expect(() =>
        contactResponse({ responseHeaders: new Headers(), setHeader: () => {} }, { records: [Array(2)] }),
    ).toThrow(expect.objectContaining({ statusCode: 500, body: expect.objectContaining({ code: 'CONTACT_OUTPUT' }) }))

    // Root baseURL with trailing slash (`prefix === ''`) and custom basePath with trailing slash.
    expect(isContactRequest('http://localhost:3000/contact/create', 'http://localhost:3000/')).toBe(true)
    expect(isContactRequest('/custom/auth/contact/feedback/list/', '/custom/auth/')).toBe(true)
    expect(isContactRequest('/auth/contact/create', undefined)).toBe(true)
    expect(isContactRequest('/custom/contact/list', '')).toBe(true)
    expect(isContactRequest('/api/auth/contact/feedback/create/', undefined)).toBe(true)

    // SSR with relative baseURL matches relative requests and rejects external or mismatched origins.
    expect(isContactRequest('/auth/contact/feedback/list', '/auth')).toBe(true)
    expect(isContactRequest('/api/auth/contact/create', '/api/auth')).toBe(true)
    expect(isContactRequest('http://localhost:3000/auth/contact/feedback/list', '/auth')).toBe(false)
    expect(isContactRequest('https://evil.example/api/auth/contact/read', '/api/auth')).toBe(false)
    expect(isContactRequest('https://evil.example/contact/read', '/')).toBe(false)
    expect(isContactRequest('https://evil.example/auth/contact/read', ' http://localhost:3000/auth')).toBe(false)
    expect(isContactRequest('//evil.test/auth/contact/create', '/auth')).toBe(false)

    // Browser origin rejects cross-origin targets even with relative baseURL or omitted baseURL.
    vi.stubGlobal('location', { origin: 'https://app.example' })
    expect(isContactRequest('/auth/contact/feedback/list', '/auth')).toBe(true)
    expect(isContactRequest('https://app.example/auth/contact/feedback/list', '/auth')).toBe(true)
    expect(isContactRequest('https://elsewhere.test/auth/contact/feedback/list', '/auth')).toBe(false)
    expect(isContactRequest('https://app.example/custom/contact/create', undefined)).toBe(true)
    expect(isContactRequest('https://elsewhere.test/custom/contact/create', undefined)).toBe(false)
})
