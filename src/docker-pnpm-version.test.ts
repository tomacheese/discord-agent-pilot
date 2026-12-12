import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const read = (relativePath: string): string =>
  // eslint-disable-next-line unicorn/prefer-module
  readFileSync(path.join(__dirname, relativePath), 'utf8')

describe('pnpm version', () => {
  it('uses the same pnpm version in the Dockerfile image tag and packageManager', () => {
    const image = /ghcr\.io\/pnpm\/pnpm:(\d+\.\d+\.\d+)-alpine/.exec(
      read('../Dockerfile')
    )?.[1]
    const packageManager = /^pnpm@(\d+\.\d+\.\d+)/.exec(
      (JSON.parse(read('../package.json')) as { packageManager: string })
        .packageManager
    )?.[1]

    expect(image).toBeDefined()
    expect(packageManager).toBeDefined()
    expect(
      image,
      `Dockerfile pnpm image tag (${String(image)}) must equal package.json packageManager (${String(packageManager)}); update the Dockerfile tag`
    ).toBe(packageManager)
  })
})
