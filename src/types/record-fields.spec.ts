import { readdirSync } from 'node:fs'
import { join } from 'node:path'

import { z } from 'zod'

import { DATA_KEYED_FIELDS } from '../common/lib/zod-issues.js'

// Records whose keys the gateway names itself, so a log may print them: the session statuses, and
// the indicators of the health answer (`info`, `error`, `details`)
const OWN_KEYS = new Set(['byStatus', 'info', 'error', 'details'])

interface JsonSchema {
  properties?: Record<string, JsonSchema>
  propertyNames?: unknown
  additionalProperties?: JsonSchema | boolean
  anyOf?: JsonSchema[]
  allOf?: JsonSchema[]
  oneOf?: JsonSchema[]
  items?: JsonSchema
  $defs?: Record<string, JsonSchema>
}

// A record whose values can fail a parse: only then is one of its keys in the path of an issue
const failableRecord = (node: JsonSchema): boolean =>
  (node.propertyNames !== undefined &&
    typeof node.additionalProperties === 'object' &&
    Object.keys(node.additionalProperties).length > 0) ||
  [...(node.anyOf ?? []), ...(node.oneOf ?? [])].some(failableRecord)

// A record no field name leads to (a whole schema, the items of a list, the values of a record)
// cannot be masked by name, so it is reported as such
const UNNAMED = '(a record under no field name)'

function recordFields(node: JsonSchema, found: Set<string>): Set<string> {
  for (const [name, child] of Object.entries(node.properties ?? {})) {
    if (failableRecord(child)) found.add(name)
    recordFields(child, found)
  }
  const unnamed = [
    ...(node.items ? [node.items] : []),
    ...(typeof node.additionalProperties === 'object' ? [node.additionalProperties] : [])
  ]
  if (unnamed.some(failableRecord)) found.add(UNNAMED)
  const nested = [
    ...(node.anyOf ?? []),
    ...(node.allOf ?? []),
    ...(node.oneOf ?? []),
    ...Object.values(node.$defs ?? {}),
    ...unnamed
  ]
  for (const child of nested) recordFields(child, found)
  return found
}

// Every module of the folder, so that a new one is covered the day it appears
function typeModules(): object[] {
  return readdirSync(__dirname)
    .filter(file => file.endsWith('.ts') && !file.endsWith('.spec.ts'))
    .map(file => jest.requireActual<object>(join(__dirname, file)))
}

function schemaOf(value: unknown): z.ZodType | undefined {
  if (value instanceof z.ZodType) return value
  if (typeof value !== 'function' || !('schema' in value)) return undefined
  return value.schema instanceof z.ZodType ? value.schema : undefined
}

describe('the records of the schemas', () => {
  it('are all listed as keyed by data, or as keyed by names of the gateway', () => {
    const found = new Set<string>()
    const modules = typeModules()
    expect(modules.length).toBeGreaterThan(15)
    for (const module of modules) {
      for (const exported of Object.values(module)) {
        const schema = schemaOf(exported)
        if (schema === undefined) continue
        const json = z.toJSONSchema(schema, { unrepresentable: 'any', io: 'input' })
        if (failableRecord(json as JsonSchema)) found.add(UNNAMED)
        recordFields(json as JsonSchema, found)
      }
    }

    expect([...found].filter(name => !DATA_KEYED_FIELDS.has(name) && !OWN_KEYS.has(name))).toEqual(
      []
    )
    // The list is not larger than the schemas: a name left on it would hide a field for nothing
    expect([...DATA_KEYED_FIELDS].filter(name => !found.has(name))).toEqual([])
  })
})
