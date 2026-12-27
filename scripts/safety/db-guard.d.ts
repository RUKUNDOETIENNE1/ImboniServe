declare module '*/safety/require-safe-db' {}
declare module '*/safety/require-confirmed-db' {}
declare module '*db-guard' {
  export function classifyDbUrl(raw: string | null | undefined): { kind: string; db?: string; fingerprint?: string }
  export function evaluateDbTarget(opts?: object): { ok: boolean; confirmed?: boolean; fingerprint?: string | null }
  export function requireSafeDb(context?: string): unknown
  export function requireConfirmedDb(context?: string): unknown
  export function warnIfRemoteDbTarget(): void
  export function resolveTestDbTarget(opts?: { env?: NodeJS.ProcessEnv; cwd?: string }): {
    mode: 'use' | 'fail' | 'poison'
    url?: string
    reason?: string
    source?: string
  }
}
