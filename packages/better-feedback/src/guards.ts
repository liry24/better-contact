/* oxlint-disable no-await-in-loop -- Guard composition runs guards sequentially in configuration order. */
import { APIError } from 'better-auth/api'

import { pack } from './canonical'
import type { FeedbackAccessContext, FeedbackAnonymousScopeResolver } from './types'

export type HmacAnonymousScopeOptions = {
    secret: string | Uint8Array
    cookie?: string | undefined
    ipHeader?: string | undefined
    extract?: ((context: { model: string; headers: Headers }) => string | null | Promise<string | null>) | undefined
    includeUserAgent?: boolean | undefined
}

function readCookie(header: string | null, name: string): string | null {
    if (!header) return null
    for (const part of header.split(';')) {
        const separator = part.indexOf('=')
        if (separator === -1) continue
        const key = part.slice(0, separator).trim()
        if (key !== name) continue
        const raw = part.slice(separator + 1).trim()
        if (!raw) return null
        try {
            return decodeURIComponent(raw)
        } catch {
            return raw
        }
    }
    return null
}

function readIpHeader(headers: Headers, headerName: string): string | null {
    const raw = headers.get(headerName)
    if (!raw) return null
    const value = headerName.toLowerCase() === 'x-forwarded-for' ? (raw.split(',')[0] ?? '') : raw
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
}

/** Derives a privacy-preserving 64-char HMAC-SHA256 anonymous scope from a verified extractor, cookie, or IP header. */
export function hmacAnonymousScope(options: HmacAnonymousScopeOptions): FeedbackAnonymousScopeResolver {
    const secretBytes =
        typeof options.secret === 'string'
            ? new TextEncoder().encode(options.secret)
            : options.secret instanceof Uint8Array
              ? new Uint8Array(options.secret)
              : null
    if (!secretBytes || secretBytes.byteLength < 16) {
        throw new Error('hmacAnonymousScope requires a secret of at least 16 bytes')
    }
    if (options.cookie !== undefined && !options.cookie.trim()) {
        throw new Error('hmacAnonymousScope cookie name must be non-empty')
    }
    if (options.ipHeader !== undefined && !options.ipHeader.trim()) {
        throw new Error('hmacAnonymousScope ipHeader name must be non-empty')
    }
    if (options.extract !== undefined && typeof options.extract !== 'function') {
        throw new Error('hmacAnonymousScope extract must be a function')
    }
    if (!options.extract && !options.cookie && !options.ipHeader) {
        throw new Error('hmacAnonymousScope requires at least one of extract, cookie, or ipHeader')
    }
    const keyMaterial = new Uint8Array(secretBytes)
    let keyPromise: Promise<CryptoKey> | undefined
    const getKey = () => {
        keyPromise ??= crypto.subtle.importKey('raw', keyMaterial, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
        return keyPromise
    }
    const encoder = new TextEncoder()
    const cookieName = options.cookie?.trim()
    const ipHeader = options.ipHeader?.trim()
    const includeUserAgent = options.includeUserAgent === true
    return async ({ model, headers }) => {
        let sourceTag: 'extract' | 'cookie' | 'ipHeader' | null = null
        let raw: string | null = null
        if (options.extract) {
            const extracted = await options.extract({ model, headers })
            if (typeof extracted === 'string' && extracted.length > 0) {
                sourceTag = 'extract'
                raw = extracted
            }
        }
        if (raw === null && cookieName) {
            const cookieValue = readCookie(headers.get('cookie'), cookieName)
            if (cookieValue !== null && cookieValue.length > 0) {
                sourceTag = 'cookie'
                raw = cookieValue
            }
        }
        if (raw === null && ipHeader) {
            const ipValue = readIpHeader(headers, ipHeader)
            if (ipValue !== null && ipValue.length > 0) {
                sourceTag = 'ipHeader'
                raw = ipValue
            }
        }
        if (sourceTag === null || raw === null || !raw.length) return null
        const payload = pack([
            'feedback-anon-hmac-v1',
            model,
            sourceTag,
            raw,
            ...(includeUserAgent ? [headers.get('user-agent') ?? ''] : []),
        ])
        const signature = await crypto.subtle.sign('HMAC', await getKey(), encoder.encode(payload))
        return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
    }
}

export type TurnstileGuardOptions = {
    secret: string
    header?: string | undefined
    ipHeader?: string | undefined
    timeoutMs?: number | undefined
    maxTokenLength?: number | undefined
    verifyUrl?: string | undefined
    skipAuthenticated?: boolean | undefined
    fetch?: typeof globalThis.fetch | undefined
}

/** Fail-closed Cloudflare Turnstile verification guard for `feedback({ guard })`. */
export function turnstileGuard(options: TurnstileGuardOptions): (context: FeedbackAccessContext) => Promise<void> {
    if (typeof options.secret !== 'string' || !options.secret.trim()) {
        throw new Error('turnstileGuard requires a non-empty secret')
    }
    const timeoutMs = options.timeoutMs ?? 5000
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error('turnstileGuard timeoutMs must be a positive finite number')
    }
    const maxTokenLength = options.maxTokenLength ?? 2048
    if (typeof maxTokenLength !== 'number' || !Number.isInteger(maxTokenLength) || maxTokenLength < 1) {
        throw new Error('turnstileGuard maxTokenLength must be a positive integer')
    }
    const header = options.header ?? 'x-turnstile-token'
    if (typeof header !== 'string' || !header.trim()) {
        throw new Error('turnstileGuard header must be non-empty')
    }
    if (options.ipHeader !== undefined && !options.ipHeader.trim()) {
        throw new Error('turnstileGuard ipHeader must be non-empty')
    }
    const ipHeader = options.ipHeader?.trim()
    const verifyUrl = options.verifyUrl ?? 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
    if (typeof verifyUrl !== 'string' || !verifyUrl.trim()) {
        throw new Error('turnstileGuard verifyUrl must be non-empty')
    }
    const parsedVerifyUrl = new URL(verifyUrl)
    if (parsedVerifyUrl.protocol !== 'https:' && parsedVerifyUrl.protocol !== 'http:') {
        throw new Error('turnstileGuard verifyUrl must use http or https')
    }
    const skipAuthenticated = options.skipAuthenticated === true
    const fetchFn = options.fetch ?? globalThis.fetch

    return async (context) => {
        if (skipAuthenticated && context.session !== null) return
        const token = context.headers.get(header)?.trim() ?? ''
        if (!token || token.length > maxTokenLength) {
            throw APIError.from('FORBIDDEN', {
                code: 'FEEDBACK_TURNSTILE',
                message: !token ? 'Human verification token is required' : 'Human verification failed',
            })
        }
        const params = new URLSearchParams({
            secret: options.secret,
            response: token,
        })
        const remoteIp = ipHeader ? readIpHeader(context.headers, ipHeader) : null
        if (remoteIp) {
            params.set('remoteip', remoteIp)
        }
        const controller = new AbortController()
        const timer = setTimeout(() => {
            controller.abort()
        }, timeoutMs)
        try {
            const response = await fetchFn(verifyUrl, {
                method: 'POST',
                body: params,
                signal: controller.signal,
            })
            if (!response.ok) {
                throw APIError.from('FORBIDDEN', {
                    code: 'FEEDBACK_TURNSTILE',
                    message: 'Human verification failed',
                })
            }
            const body: unknown = await response.json()
            if (body === null || typeof body !== 'object' || !('success' in body) || body.success !== true) {
                throw APIError.from('FORBIDDEN', {
                    code: 'FEEDBACK_TURNSTILE',
                    message: 'Human verification failed',
                })
            }
        } catch (error) {
            if (error instanceof APIError) throw error
            throw APIError.from('FORBIDDEN', {
                code: 'FEEDBACK_TURNSTILE',
                message: 'Human verification failed',
            })
        } finally {
            clearTimeout(timer)
        }
    }
}

export function composeGuards<C extends FeedbackAccessContext = FeedbackAccessContext>(
    ...guards: readonly (((context: C) => void | Promise<void>) | undefined)[]
): (context: C) => Promise<void> {
    return async (context) => {
        for (const guard of guards) {
            if (guard) await guard(context)
        }
    }
}
