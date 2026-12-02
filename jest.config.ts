import type { Config } from 'jest';

const config: Config = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/tests'],
  testMatch: ['**/*.test.ts'],
  transform: {
    // Compile tests with the same strict settings as the app build
    '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }],
  },
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
  },
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/main.ts',
    '!src/prisma/**',
  ],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov'],
  verbose: true,
  testTimeout: 30000,
  // Removes reviews, inbox entries and alerts left pointing at deleted test rows
  globalSetup: '<rootDir>/tests/helpers/setup.ts',
  globalTeardown: '<rootDir>/tests/helpers/teardown.ts',
  setupFilesAfterEnv: ['<rootDir>/tests/helpers/audit-reason.ts'],
};

export default config;
