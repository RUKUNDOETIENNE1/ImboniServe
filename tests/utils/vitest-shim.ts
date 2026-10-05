// Maps the `vitest` API used by the HIE-family test suites (the __tests__ folders under src/lib)
// onto Jest, so they run under the project's standard test command instead of silently not running.
import { jest } from '@jest/globals'

const g: any = globalThis

export const describe = g.describe
export const it = g.it
export const test = g.test
export const expect = g.expect
export const beforeAll = g.beforeAll
export const afterAll = g.afterAll
export const beforeEach = g.beforeEach
export const afterEach = g.afterEach
export const vi = jest
