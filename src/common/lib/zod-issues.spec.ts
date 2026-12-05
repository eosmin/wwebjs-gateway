import { z } from 'zod'

import { leafIssues } from './zod-issues.js'

const paths = (schema: z.ZodType, value: unknown): string[] => {
  const result = schema.safeParse(value)
  if (result.success) throw new Error('unreachable')
  return leafIssues(result.error).map(issue => `${issue.path.join('.')} ${issue.code}`)
}

describe('leafIssues', () => {
  it('gives the issues of a plain object as they are', () => {
    expect(paths(z.object({ a: z.string() }), {})).toEqual(['a invalid_type'])
  })

  it('looks inside unions, nested ones too', () => {
    const inner = z.union([z.object({ b: z.string() }), z.object({ c: z.string() })])
    const schema = z.object({ a: z.union([inner, z.object({ d: z.string() })]) })

    expect(paths(schema, { a: {} })).toEqual([
      'a.b invalid_type',
      'a.c invalid_type',
      'a.d invalid_type'
    ])
  })

  // `z.json()` is a union of scalars, lists and records: inside it the path is made of the keys of
  // the data, which can be anything a person wrote
  it('stops at a union that takes any JSON, before the keys of the data', () => {
    const schema = z.object({ raw: z.json() })

    expect(paths(schema, { raw: { 'Ana secret': { x: undefined } } })).toEqual([
      'raw invalid_union'
    ])
  })

  it('stops at a union of a value and a shape', () => {
    const schema = z.object({ to: z.union([z.string(), z.object({ id: z.string() })]) })

    expect(paths(schema, { to: {} })).toEqual(['to invalid_union'])
  })

  it('masks a key of a record that is not the name of a field', () => {
    const schema = z.object({ by: z.record(z.string(), z.object({ n: z.number() })) })

    expect(paths(schema, { by: { '5215500000000@c.us': {}, '5215500000000': {} } })).toEqual([
      'by.*.n invalid_type',
      'by.*.n invalid_type'
    ])
  })

  it('keeps a union that names no branch', () => {
    const schema = z.discriminatedUnion('kind', [z.object({ kind: z.literal('a') })])

    expect(paths(schema, { kind: 'z' })).toEqual(['kind invalid_union'])
  })
})

// A key of these records comes from WhatsApp or from the caller, and one can look like the name of
// a field: a day, a participant, a setting somebody named
describe('leafIssues and the records whose keys are data', () => {
  it.each(['config', 'participants', 'settings'])('masks every key under %s', field => {
    const schema = z.object({
      data: z.object({ [field]: z.record(z.string(), z.object({ n: z.number() })) })
    })

    expect(paths(schema, { data: { [field]: { SecretName: {} } } })).toEqual([
      `data.${field}.*.n invalid_type`
    ])
  })

  it('masks the key a union refused under such a record', () => {
    const schema = z.object({ settings: z.record(z.string(), z.json()) })

    expect(paths(schema, { settings: { SecretName: undefined } })).toEqual([
      'settings.* invalid_union'
    ])
  })
})
