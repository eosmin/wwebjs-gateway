import type { z } from 'zod'

export interface LeafIssue {
  path: PropertyKey[]
  code: string
}

// What the name of a field looks like. A key of a record can be anything the data holds (a chat id,
// a phone number, a text), and none of that may reach a log
const FIELD_NAME = /^[A-Za-z_]\w{0,40}$/
const MASKED = '*'

const segment = (key: PropertyKey): PropertyKey =>
  typeof key === 'string' && !FIELD_NAME.test(key) ? MASKED : key

// A union is looked into only when every branch got past the value itself and failed inside, as the
// branches of a union of shapes do. When a branch refused the value at once, the union takes values
// of different kinds (`z.json()` is one), and the paths inside are keys of the data.
const isUnionOfShapes = (branches: readonly z.core.$ZodIssue[][]): boolean =>
  branches.length > 0 && branches.every(branch => branch.every(failedInside))

// A union nested in a union of shapes is one too, and refuses nothing of its own
const failedInside = (issue: z.core.$ZodIssue): boolean =>
  issue.path.length > 0 || (issue.code === 'invalid_union' && isUnionOfShapes(issue.errors))

// The issues of a failed parse, looking inside a union of shapes too: its own issue only says that
// no branch fit, and the fields that failed are in the issues of the branches, with paths relative to
// the union. Only paths and codes come out, never the values, which are personal data.
export function leafIssues(error: z.ZodError): LeafIssue[] {
  const leaves = (issues: readonly z.core.$ZodIssue[], under: PropertyKey[]): LeafIssue[] =>
    issues.flatMap(issue => {
      const path = [...under, ...issue.path.map(segment)]
      if (issue.code !== 'invalid_union' || !isUnionOfShapes(issue.errors)) {
        return [{ path, code: issue.code }]
      }
      return issue.errors.flatMap(branch => leaves(branch, path))
    })
  return leaves(error.issues, [])
}
