import { contactPath, dateDepthLimit, dateHeaderLimit, datePathLimit, objectValue, unsafePathKeys } from './wire'
const invalid = () => new Error('Missing or invalid contact date metadata')
function validPath(value: unknown): value is string[] {
    return (
        Array.isArray(value) &&
        value.length > 0 &&
        value.length <= dateDepthLimit &&
        value.every((key: unknown) => typeof key === 'string' && !unsafePathKeys.has(key))
    )
}

export function isContactRequest(url: string | URL, baseURL: string | undefined): boolean {
    const target = new URL(url, 'http://contact.invalid')
    if (!baseURL) {
        if (
            typeof url !== 'string' ||
            /^[a-zA-Z][a-zA-Z\d+.-]*:/u.test(url) ||
            target.origin !== 'http://contact.invalid'
        )
            return false
        const path = target.pathname
        return contactPath(path) || (path.startsWith('/api/auth/') && contactPath(path.slice('/api/auth'.length)))
    }
    const base = new URL(baseURL, 'http://contact.invalid')
    const prefix = base.pathname.replace(/\/$/u, '')
    return (
        target.origin === base.origin &&
        target.pathname.startsWith(`${prefix}/`) &&
        contactPath(target.pathname.slice(prefix.length))
    )
}
export function parseContactResponse(text: string, header: string | null): unknown {
    if (!header || header.length > dateHeaderLimit || /[^\x20-\x7e]/u.test(header)) throw invalid()
    let metadata: unknown
    try {
        metadata = JSON.parse(header)
    } catch {
        throw invalid()
    }
    if (
        !objectValue(metadata) ||
        metadata.v !== 1 ||
        Object.keys(metadata).some((key) => !['v', 'paths'].includes(key)) ||
        !Array.isArray(metadata.paths) ||
        metadata.paths.length > datePathLimit
    )
        throw invalid()
    const value: unknown = JSON.parse(text)
    const seen = new Set<string>()
    const targets: { parent: Record<string, unknown>; key: string; date: Date }[] = []
    function visit(
        current: unknown,
        path: readonly string[],
        index: number,
        resolved: string[],
        parent?: Record<string, unknown>,
        nullable = false,
    ) {
        if (index < path.length) {
            const key = path[index]!
            if (key === '*') {
                if (!objectValue(current) || !Array.isArray(current)) throw invalid()
                for (let i = 0; i < current.length; i++)
                    visit(current[i], path, index + 1, [...resolved, String(i)], current, true)
                return
            }
            if (!objectValue(current)) throw invalid()
            if (Array.isArray(current) && !/^(?:0|[1-9]\d*)$/u.test(key)) throw invalid()
            if (!Object.hasOwn(current, key)) {
                if (nullable) return
                throw invalid()
            }
            visit(current[key], path, index + 1, [...resolved, key], current, nullable)
            return
        }
        const identity = JSON.stringify(resolved)
        if (seen.has(identity)) throw invalid()
        seen.add(identity)
        if (nullable && current === null) return
        if (typeof current !== 'string') throw invalid()
        const date = new Date(current)
        if (!Number.isFinite(date.getTime()) || date.toISOString() !== current) throw invalid()
        targets.push({ parent: parent!, key: resolved.at(-1)!, date })
    }
    for (const path of metadata.paths as unknown[]) {
        if (!validPath(path)) throw invalid()
        const count = targets.length
        visit(value, path, 0, [])
        if (targets.length === count) throw invalid()
    }
    // Validate every path before assigning, and never traverse an inherited/prototype property.
    for (const target of targets)
        Object.defineProperty(target.parent, target.key, {
            value: target.date,
            enumerable: true,
            configurable: true,
            writable: true,
        })
    return value
}
