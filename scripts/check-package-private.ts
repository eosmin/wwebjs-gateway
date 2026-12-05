// The guard of the publish job (step 11.6): the image may only be pushed to a package that is read as
// private right before. A public package cannot be made private again, so anything else than a clear
// answer of `private` refuses: another visibility, a package that is not there (the push would create
// it, and a workflow creates it with the visibility of the repository, which is public), a token that
// cannot read it, an API that does not answer. It needs only Node, which strips the types itself.
import { env } from 'node:process'

const TIMEOUT_MS = 15_000

function required(name: string): string {
  const value = env[name]
  if (value === undefined || value === '') throw new Error(`${name} is not set`)
  return value
}

async function visibilityOf(owner: string, name: string, token: string): Promise<unknown> {
  const api = env['GITHUB_API_URL'] ?? 'https://api.github.com'
  const path = `/users/${encodeURIComponent(owner)}/packages/container/${encodeURIComponent(name)}`
  const response = await fetch(`${api}${path}`, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28'
    },
    // The token goes to the API and nowhere it points to
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  if (response.status !== 200) {
    await response.body?.cancel()
    throw new Error(`the package could not be read (HTTP ${response.status})`)
  }
  const body: unknown = await response.json()
  return typeof body === 'object' && body !== null && 'visibility' in body
    ? body.visibility
    : undefined
}

try {
  const token = required('GITHUB_TOKEN')
  const owner = required('PACKAGE_OWNER')
  const name = required('PACKAGE_NAME')
  if ((await visibilityOf(owner, name, token)) !== 'private') {
    throw new Error(`the package ${owner}/${name} is not private`)
  }
  console.log(`the package ${owner}/${name} is private`)
} catch (error: unknown) {
  // The message only: neither the body of an answer nor a header of the request
  console.error(`refusing to publish: ${error instanceof Error ? error.message : 'unknown error'}`)
  process.exitCode = 1
}
