import { chmod, lstat, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

// The saved login of a session is the folder LocalAuth keeps in WWEBJS_DATA_PATH (`session-<id>`).
// This module moves it aside and removes it for good only after a waiting time, and needs no browser
// and no client. (The only folder it removes at once is the empty profile a probe left behind.) It
// never deletes a login: a login that WhatsApp did not really revoke (a network
// fault looked like one) can be put back by moving the folder again.

const SESSION_ID = /^[-_\w]{1,64}$/
export const QUARANTINE_DIR = '.quarantine'
export const DAY_MS = 86_400_000
// `session-<id>-<ms since epoch>`; the id may contain hyphens and digits, the stamp is the last part.
// The login of a session that was deleted is `removed-session-<id>-<ms>`, and the one left by a LOGOUT
// of WhatsApp is `logged-out-session-<id>-<ms>`: they are kept and purged the same way, but they do not
// count as one of the quarantines the cap of the stalled logins looks for.
const QUARANTINED = /^(removed-|logged-out-)?session-([-_\w]{1,64})-(\d{10,})$/
// The profile folder of a stale-login probe: exactly the id the session manager gives one
const PROBE_PROFILE = /^session-(probe-[0-9a-f]{12})$/

export const isSessionId = (id: string): boolean => SESSION_ID.test(id)

// The folder of this session, or an error: an id that is not valid could leave the data folder
export function profileDirOf(dataPath: string, id: string): string {
  if (!SESSION_ID.test(id)) throw new Error('invalid session id')
  const root = resolve(dataPath)
  const dir = resolve(root, `session-${id}`)
  if (!dir.startsWith(root + sep)) throw new Error('profile folder outside the data folder')
  return dir
}

const quarantineRoot = (dataPath: string): string => join(resolve(dataPath), QUARANTINE_DIR)

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

// A real folder, not a link to one: the quarantine is never read or cleaned through a symlink
async function isRealDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path)
    return info.isDirectory() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

export const hasSavedLogin = (dataPath: string, id: string): Promise<boolean> =>
  isDirectory(profileDirOf(dataPath, id))

// Moves the folder to `.quarantine/session-<id>-<ms>` (a rename inside the data folder: atomic, no
// copy). Resolves to where it went, or undefined when there was nothing to move.
export async function quarantineSavedLogin(
  dataPath: string,
  id: string,
  now: Date = new Date(),
  options: { origin?: 'removed' | 'logged-out' } = {}
): Promise<string | undefined> {
  const source = profileDirOf(dataPath, id)
  if (!(await isDirectory(source))) return undefined
  const root = quarantineRoot(dataPath)
  await mkdir(root, { recursive: true, mode: 0o700 })
  // Looked at before the mode is set: `chmod` follows a link and would change what it points at
  if (!(await isRealDirectory(root))) throw new Error('quarantine folder is not a folder')
  // An existing folder keeps its mode in `mkdir`, and the umask can narrow a new one: say it
  await chmod(root, 0o700)
  const prefix = options.origin === undefined ? '' : `${options.origin}-`
  const target = join(root, `${prefix}session-${id}-${now.getTime()}`)
  // Never over an earlier quarantine of the same millisecond
  if (await isDirectory(target)) throw new Error('quarantine target exists')
  await rename(source, target)
  return target
}

interface Quarantined {
  id: string
  at: number
  path: string
  // Not counted by the cap of one quarantine per day
  uncounted: boolean
}

async function quarantined(dataPath: string): Promise<Quarantined[]> {
  const root = quarantineRoot(dataPath)
  if (!(await isRealDirectory(root))) return []
  let names: string[]
  try {
    names = await readdir(root)
  } catch {
    return []
  }
  const found: Quarantined[] = []
  for (const name of names) {
    const match = QUARANTINED.exec(name)
    if (match?.[2] && match[3] && (await isRealDirectory(join(root, name)))) {
      found.push({
        id: match[2],
        at: Number(match[3]),
        path: join(root, name),
        uncounted: match[1] !== undefined
      })
    }
  }
  return found
}

// Was the login of this session quarantined (by the gateway, not by a deletion) within the last `windowMs`? Read from the folder names, so
// the answer survives a restart of the gateway.
export async function wasQuarantinedWithin(
  dataPath: string,
  id: string,
  windowMs: number,
  now: Date = new Date()
): Promise<boolean> {
  profileDirOf(dataPath, id)
  return (await quarantined(dataPath)).some(
    entry => !entry.uncounted && entry.id === id && now.getTime() - entry.at < windowMs
  )
}

// Removes what has been in quarantine for longer than `ttlMs`. Only entries named by
// `quarantineSavedLogin` inside `.quarantine` are looked at; anything else there stays.
export async function purgeExpiredQuarantine(
  dataPath: string,
  ttlMs: number,
  now: Date = new Date()
): Promise<number> {
  let removed = 0
  for (const entry of await quarantined(dataPath)) {
    if (now.getTime() - entry.at < ttlMs) continue
    await rm(entry.path, { recursive: true, force: true })
    removed++
  }
  return removed
}

// Removes the throwaway profiles that a probe left behind (the gateway died while it ran). They
// hold no account. A folder that a session row claims is a login and stays: the prefix was not always
// reserved. Younger than `maxAgeMs` it may be the one of a probe that is running.
export async function sweepProbeProfiles(
  dataPath: string,
  maxAgeMs: number,
  sessionIds: readonly string[],
  now: Date = new Date()
): Promise<number> {
  const claimed = new Set(sessionIds.map(id => id.toLowerCase()))
  const root = resolve(dataPath)
  let names: string[]
  try {
    names = await readdir(root)
  } catch {
    return 0
  }
  let removed = 0
  let failure: { error: unknown } | undefined
  for (const name of names) {
    const id = PROBE_PROFILE.exec(name)?.[1]
    const path = join(root, name)
    if (id === undefined || claimed.has(id) || !(await isRealDirectory(path))) continue
    // One folder that cannot be looked at or removed must not keep the others for good
    try {
      if (now.getTime() - (await stat(path)).mtimeMs < maxAgeMs) continue
      await rm(path, { recursive: true, force: true })
      removed++
    } catch (error: unknown) {
      failure ??= { error }
    }
  }
  if (failure !== undefined) throw failure.error
  return removed
}

// Puts a login that `quarantineSavedLogin` moved back where LocalAuth keeps it, for a step that failed
// after the move. Only a folder inside this data folder's quarantine, and never over a login that is
// there: false then (the login stays in quarantine).
export async function restoreSavedLogin(
  dataPath: string,
  id: string,
  quarantinedAt: string
): Promise<boolean> {
  const source = profileDirOf(dataPath, id)
  const root = quarantineRoot(dataPath)
  if (resolve(quarantinedAt, '..') !== root || !(await isRealDirectory(quarantinedAt))) return false
  if (await isDirectory(source)) return false
  await rename(quarantinedAt, source)
  return true
}
