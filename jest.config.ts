import type { Config } from 'jest';

const config: Config = {
  testEnvironment: 'node',
  roots: ['<rootDir>/tests', '<rootDir>/src/lib'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    '^vitest$': '<rootDir>/tests/utils/vitest-shim.ts',
    // nanoid v5 is ESM-only; map it to a CJS shim so suites that load modules
    // importing it (e.g. die/shadow services via API handlers) run under Jest.
    '^nanoid$': '<rootDir>/tests/utils/nanoid-shim.ts',
    '^nanoid/(.*)$': '<rootDir>/tests/utils/nanoid-shim.ts',
    '^@tests/(.*)$': '<rootDir>/tests/$1',
  },
  transform: {
    '^.+\\.tsx?$': ['ts-jest', {
      tsconfig: '<rootDir>/tsconfig.component-test.json',
      diagnostics: false,
    }],
  },
  setupFilesAfterEnv: ['<rootDir>/tests/utils/setup.ts'],
  testMatch: [
    '**/tests/**/*.test.ts',
    '**/tests/**/*.test.tsx',
    '<rootDir>/src/lib/**/__tests__/**/*.test.ts',
  ],
  // tests/accessibility is a Playwright suite — it runs under `npx playwright test`,
  // not Jest. Excluding it prevents a guaranteed "failed to run" suite.
  testPathIgnorePatterns: [
    '/node_modules/',
    '<rootDir>/tests/accessibility/',
    '<rootDir>/tests/e2e/',
  ],
  collectCoverageFrom: [
    'src/lib/services/**/*.ts',
    'src/lib/pricing/**/*.ts',
    'src/pages/api/**/*.ts',
    '!src/**/*.d.ts',
  ],
  coverageThreshold: {
    global: {
      branches: 70,
      functions: 80,
      lines: 80,
      statements: 80,
    },
  },
  maxWorkers: '50%',
  testTimeout: 30000,
};

export default config;
