import { fail } from './schema'
import { dateDepthLimit, dateHeader, dateHeaderLimit, datePathLimit, objectValue, unsafePathKeys } from './wire'

type ResponseHeaders = { setHeader: (name: string, value: string) => void; responseHeaders: Headers }

function isCompatiblePath(target: unknown, path: readonly string[], index = 0): boolean {
    if (index === path.length) {
        return target === null || target === undefined || (target instanceof Date && Number.isFinite(target.getTime()))
    }
    const key = path[index]!
    return key === '*'
        ? Array.isArray(target) && target.every((item) => isCompatiblePath(item, path, index + 1))
        : objectValue(target) &&
              (!Array.isArray(target) || /^(?:0|[1-9]\d*)$/u.test(key)) &&
              (!Object.hasOwn(target, key) ||
                  target[key] === undefined ||
                  isCompatiblePath(target[key], path, index + 1))
}

function dateMetadata(value: unknown): string {
    const ancestors = new Set<object>()
    let nodes = 0
    function collect(current: unknown, depth: number): string[][] {
        if (++nodes > 100_000 || depth > dateDepthLimit) throw new Error('Feedback output traversal limit')
        if (current instanceof Date) {
            if (depth === 0 || !Number.isFinite(current.getTime()) || current.toJSON !== Date.prototype.toJSON)
                throw new Error('Unsupported feedback date output')
            return [[]]
        }
        if (current === null || current === undefined || typeof current === 'string' || typeof current === 'boolean')
            return []
        if (typeof current === 'number' && Number.isFinite(current)) return []
        if (
            !objectValue(current) ||
            ancestors.has(current) ||
            (!Array.isArray(current) && ![null, Object.prototype].includes(Object.getPrototypeOf(current)))
        )
            throw new Error('Unsupported feedback output value')
        const keys = Reflect.ownKeys(current)
        if (keys.length !== (Array.isArray(current) ? current.length + 1 : Object.keys(current).length))
            throw new Error('Unsupported feedback output properties')
        ancestors.add(current)
        try {
            if (!Array.isArray(current)) {
                const paths: string[][] = []
                for (const [key, child] of Object.entries(current)) {
                    const childPaths = collect(child, depth + 1)
                    if (childPaths.length && (unsafePathKeys.has(key) || key === '*'))
                        throw new Error('Unsupported feedback date output')
                    for (const path of childPaths) paths.push([key, ...path])
                }
                return paths
            }
            const entries: { key: string; paths: string[][] }[] = []
            for (let index = 0; index < current.length; index++) {
                if (current[index] === undefined) throw new Error('Unsupported feedback array output')
                entries.push({ key: String(index), paths: collect(current[index], depth + 1) })
            }
            const checked = new Set<string>()
            const merged = new Map<string, string[]>()
            for (const { paths } of entries) {
                for (const path of paths) {
                    const identity = JSON.stringify(path)
                    if (checked.has(identity)) continue
                    checked.add(identity)
                    if (current.every((item: unknown) => isCompatiblePath(item, path))) merged.set(identity, path)
                }
            }
            return [
                ...[...merged.values()].map((path) => ['*', ...path]),
                ...entries.flatMap(({ key, paths }) =>
                    paths.filter((path) => !merged.has(JSON.stringify(path))).map((path) => [key, ...path]),
                ),
            ]
        } finally {
            ancestors.delete(current)
        }
    }
    const paths = collect(value, 0)
    if (paths.length > datePathLimit) throw new Error('Feedback date path limit')
    // Header values must be ASCII even when a JSON output validator creates Unicode keys.
    const encoded = JSON.stringify({ v: 1, paths }).replace(/[^\x20-\x7e]/gu, (character) =>
        character
            .split('')
            .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
            .join(''),
    )
    if (encoded.length > dateHeaderLimit) throw new Error('Feedback date metadata limit')
    return encoded
}
function omitMutationRecord(value: unknown): Record<string, unknown> | undefined {
    return objectValue(value) && Object.hasOwn(value, 'record') && Object.hasOwn(value, 'output')
        ? { ...value, record: null, output: 'failed' }
        : undefined
}
/** Explicit response headers preserve the ordinary JSON body and native direct-API values. */
export function feedbackResponse<T extends object>(context: ResponseHeaders, result: T): T {
    let metadata: string
    let output = result
    try {
        metadata = dateMetadata(result)
    } catch {
        // Output limits must never turn an already accepted write into an apparent write failure.
        let fallback = omitMutationRecord(result)
        if (!fallback && 'results' in result && Array.isArray(result.results)) {
            fallback = {
                ...result,
                results: result.results.map((item: unknown) => {
                    if (!objectValue(item) || item.status !== 'success') return item
                    const saved = omitMutationRecord(item.result)
                    return saved ? { ...item, result: saved } : item
                }),
            }
        }
        if (!fallback)
            fail(
                'OUTPUT',
                'Feedback output exceeds supported transport limits; reduce the page size',
                'INTERNAL_SERVER_ERROR',
            )
        metadata = dateMetadata(fallback)
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only mutation record/output variants change; every public mutation explicitly permits this saved-output failure.
        output = fallback as T
    }
    context.setHeader(dateHeader, metadata)
    const expose =
        context.responseHeaders
            .get('access-control-expose-headers')
            ?.split(',')
            .map((name) => name.trim())
            .filter(Boolean) ?? []
    if (!expose.some((name) => name.toLowerCase() === dateHeader)) expose.push(dateHeader)
    context.setHeader('access-control-expose-headers', expose.join(', '))
    return output
}
