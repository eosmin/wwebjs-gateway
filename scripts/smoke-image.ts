// Runs INSIDE the built image and checks what a session needs from it: the browser starts with the
// exact options of the adapter, renders a page, and can be seen by the code that watches it (its
// memory, and the lock of its profile). No account and no network are involved. The image holds no
// scripts, so the file is mounted into the container, with the .mts extension that tells Node it is
// a module wherever it lies:
//   docker run -v "$PWD/scripts/smoke-image.ts:/smoke/smoke-image.mts:ro" … <image>
//   docker exec <container> node /smoke/smoke-image.mts
import { execFileSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { env, exit, getuid } from 'node:process'

import type { AppConfig } from '../src/config/env.schema.js'

const APP = '/app'
const TIMEOUT_MS = 60_000
const SESSION_ID = 'image-smoke'
// A browser with a page open holds far more than this; less means `ps` did not see its processes
const MIN_BROWSER_BYTES = 50 * 1024 * 1024

interface Browser {
  process(): { pid?: number } | null
  newPage(): Promise<{
    goto(url: string): Promise<unknown>
    evaluate(expression: string): Promise<unknown>
  }>
  close(): Promise<void>
}
interface Puppeteer {
  launch(options: object): Promise<Browser>
}
// The compiled modules of the application, by the shape of what is used here
interface EnvModule {
  parseEnv: (values: NodeJS.ProcessEnv) => AppConfig
}
interface AdapterModule {
  buildClientOptions: (
    config: AppConfig,
    sessionId: string,
    options: object
  ) => { puppeteer?: object }
}
interface MemoryModule {
  processTreeRssBytes: (pid: number) => Promise<number | undefined>
}
interface LockModule {
  releaseProfileLock: (profileDir: string) => Promise<string>
}

async function built<Module>(path: string): Promise<Module> {
  return (await import(join(APP, 'dist', path))) as Module
}

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`failed: ${what}`)
  console.log(`ok: ${what}`)
}

const versionOf = (binary: string, flag: string): string =>
  execFileSync(binary, [flag], { encoding: 'utf8', timeout: TIMEOUT_MS }).split('\n')[0] ?? ''

async function main(): Promise<void> {
  check(getuid?.() !== 0, 'the process is not root')

  const { parseEnv } = await built<EnvModule>('config/env.schema.js')
  // Read as the gateway reads it
  const config = parseEnv(env)
  const executable = config.PUPPETEER_EXECUTABLE_PATH
  check(executable !== undefined, 'the image names its browser')
  console.log(versionOf(executable ?? '', '--version'))
  console.log(versionOf(config.FFMPEG_PATH ?? 'ffmpeg', '-version'))
  check(existsSync('/usr/share/fonts/truetype/liberation'), 'the fonts are installed')

  const { buildClientOptions } = await built<AdapterModule>('whatsapp/wwebjs-adapter.js')
  const { processTreeRssBytes } = await built<MemoryModule>('infra/process/process-memory.js')
  const { releaseProfileLock } = await built<LockModule>('whatsapp/profile-lock.js')
  // The puppeteer the library itself runs on: a browser of Debian it cannot drive fails here
  const fromApp = createRequire(join(APP, 'package.json'))
  const fromLibrary = createRequire(fromApp.resolve('whatsapp-web.js'))
  const puppeteer = fromLibrary('puppeteer') as Puppeteer

  // Where LocalAuth puts the profile of a session, on the volume
  const profileDir = join(config.WWEBJS_DATA_PATH, `session-${SESSION_ID}`)
  const browser = await puppeteer.launch({
    ...buildClientOptions(config, SESSION_ID, {}).puppeteer,
    userDataDir: profileDir,
    timeout: TIMEOUT_MS
  })
  try {
    const page = await browser.newPage()
    await page.goto('data:text/html,<p>rendered</p>')
    check((await page.evaluate('document.body.innerText')) === 'rendered', 'a page renders')

    const pid = browser.process()?.pid
    check(pid !== undefined, 'the browser has a process')
    const bytes = await processTreeRssBytes(pid ?? 0)
    check((bytes ?? 0) > MIN_BROWSER_BYTES, 'the memory guard measures the browser')

    // The lock is the browser's own, and `ps` has to name its profile and its parent
    const refusal = await releaseProfileLock(profileDir).then(
      outcome => outcome,
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    )
    check(refusal.includes('a browser of this gateway'), 'the lock of a running browser is known')
  } finally {
    await browser.close()
    rmSync(profileDir, { recursive: true, force: true })
  }
}

main().then(
  () => exit(0),
  (error: unknown) => {
    console.error(error)
    exit(1)
  }
)
