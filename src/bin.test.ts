import { execFile } from 'node:child_process'
import net from 'node:net'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createRepo, ORDERS_FILES } from './test-repo.js'
import { VERSION } from './version.js'

const BIN = path.resolve('dist/bin.mjs')

let home: string
let root: string
let port: number

async function findFreePort() {
  const probe = net.createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  if (address === null || typeof address === 'string') {
    throw new Error('Could not find a free port')
  }
  await new Promise((resolve) => probe.close(resolve))
  return address.port
}

function uigraph(...args: string[]) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(
    (resolve) => {
      execFile(
        process.execPath,
        [BIN, ...args],
        {
          env: {
            ...process.env,
            HOME: home,
            UIGRAPH_PORT: String(port),
            NO_COLOR: '1',
          },
          timeout: 30_000,
        },
        (error, stdout, stderr) => {
          resolve({
            code: error === null ? 0 : Number(error.code),
            stdout,
            stderr,
          })
        }
      )
    }
  )
}

beforeAll(async () => {
  home = await createRepo({})
  root = await createRepo(ORDERS_FILES)
  port = await findFreePort()
})

afterAll(async () => {
  await uigraph('stop')
})

describe('uigraph CLI', () => {
  it('prints its version', async () => {
    expect(await uigraph('--version')).toMatchObject({
      code: 0,
      stdout: `${VERSION}\n`,
    })
  })

  it('checks artifacts without registering the repository', async () => {
    const result = await uigraph('check', root)
    expect(result).toMatchObject({ code: 0, stderr: '' })
    expect(result.stdout).toContain('Main: 1 table')
    expect(result.stdout).toContain('The UIGraph artifacts are valid')
    expect((await uigraph('status')).stdout).toContain(
      'No repositories are registered.'
    )
  })

  it('names every broken file a check finds', async () => {
    const repository = await createRepo({
      ...ORDERS_FILES,
      '.uigraph/apis/openapi.yaml': 'paths: [not closed',
      '.uigraph/diagrams/checkout/checkout.mmd': 'flowchart LR\n a--[[[> b (((',
    })
    const result = await uigraph('check', repository)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('apis[REST]')
    expect(result.stderr).toContain('architectureDiagrams[Checkout flow]')
  })

  it('fails a check when no table of a SQL schema can be read', async () => {
    const repository = await createRepo({
      ...ORDERS_FILES,
      '.uigraph/db/main.sql': 'CREATE TABEL orders (id INTEGER);',
    })
    const result = await uigraph('check', repository)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('databases[Main]: no table could be read')
    expect(result.stdout).not.toContain('artifacts are valid')
  })

  it('refuses to check a repository without artifacts', async () => {
    const repository = await createRepo({ 'README.md': '# Shop' })
    const result = await uigraph('check', repository)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(`${repository} has no UIGraph artifacts.`)
  })

  it('registers valid artifacts with sync', async () => {
    const result = await uigraph('sync', root)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain(
      `Registered with the viewer (http://127.0.0.1:${port}/)`
    )
  })

  it('refuses to sync invalid artifacts', async () => {
    const repository = await createRepo({ '.uigraph.yaml': 'version: 3\n' })
    const result = await uigraph('sync', repository)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('The UIGraph artifacts are invalid')
    expect(result.stderr).toContain('version: Invalid input: expected 1')
  })

  it('explains that a repository without artifacts needs the skill', async () => {
    const repository = await createRepo({ 'README.md': '# Shop' })
    const result = await uigraph('sync', repository)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(
      `${repository} has no UIGraph artifacts. Ask your coding agent to generate them with the UIGraph skill`
    )
  })

  it('needs both branches for a local Lens review', async () => {
    const result = await uigraph('lens', '--base', 'main')
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(
      'Pass a pull request, or both --base and --target.'
    )
  })

  it('shows why the background viewer did not start', async () => {
    const blocker = net.createServer((socket) => socket.destroy())
    await new Promise<void>((resolve) =>
      blocker.listen(port, '127.0.0.1', resolve)
    )
    try {
      const result = await uigraph('open', '--no-open', root)
      expect(result.code).toBe(1)
      expect(result.stderr).toContain(
        `Port ${port} is in use by another program`
      )
    } finally {
      await new Promise((resolve) => blocker.close(resolve))
    }
  })

  it('starts, reports and stops the viewer', async () => {
    expect(await uigraph('status')).toMatchObject({
      code: 1,
      stdout: expect.stringContaining('UIGraph viewer is not running.'),
    })

    const opened = await uigraph('open', '--no-open', root)
    expect(opened).toMatchObject({ code: 0, stderr: '' })
    expect(opened.stdout).toContain('running in the background')
    expect(opened.stdout).toContain('Registered with the viewer')

    const health = await fetch(`http://127.0.0.1:${port}/__uigraph`)
    expect(await health.text()).toBe('uigraph')

    const running = await uigraph('status')
    expect(running.code).toBe(0)
    expect(running.stdout).toContain(
      `UIGraph viewer is running at http://127.0.0.1:${port}/`
    )
    expect(running.stdout).toContain(root)

    const stopped = await uigraph('stop')
    expect(stopped.code).toBe(0)
    expect(stopped.stdout).toMatch(/Stopped the UIGraph viewer \(pid \d+\)\./)
    await expect(fetch(`http://127.0.0.1:${port}/__uigraph`)).rejects.toThrow()
  }, 30_000)
})
