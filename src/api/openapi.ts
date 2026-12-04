import type { INestApplication } from '@nestjs/common'
import { HTTP_CODE_METADATA } from '@nestjs/common/constants'
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core'
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger'
import { cleanupOpenApiDoc } from 'nestjs-zod'

import { IS_PUBLIC_KEY } from '../common/decorators/auth.decorators.js'
import { ERROR_DEFINITIONS, ErrorCode } from '../common/errors.js'
import type { AppConfig } from '../config/env.schema.js'
import { PROBE_ROUTES } from '../infra/http/http-setup.js'

import { OperationRegistryService, type RegisteredOperation } from './operation-registry.service.js'

export const DOCS_PATH = 'docs'
export const DOCS_JSON_PATH = 'docs/json'
export const API_KEY_HEADER = 'x-api-key'
const ERROR_SCHEMA = 'ErrorBody'
const JSON_MEDIA = 'application/json'
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'] as const

type ComponentSchema = NonNullable<NonNullable<OpenAPIObject['components']>['schemas']>[string]
type Operation = NonNullable<OpenAPIObject['paths'][string]['get']>

const ERROR_BODY_SCHEMA: ComponentSchema = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message', 'requestId'],
      properties: {
        code: { type: 'string', enum: Object.values(ErrorCode) },
        message: { type: 'string' },
        details: { type: 'object', additionalProperties: true },
        requestId: { type: 'string', description: 'Also sent in the x-request-id header.' }
      }
    }
  }
}

export function isSuccess(status: string): boolean {
  return /^2\d\d$/.test(status)
}

// The codes an operation can answer, grouped under the HTTP status each one maps to
interface ErrorResponse {
  description: string
  headers?: Record<string, { description: string; schema: { type: 'integer'; minimum: number } }>
  content: Record<string, { schema: { $ref: string } }>
}

const TOO_MANY_REQUESTS = 429
const SERVICE_UNAVAILABLE = 503
// The global rate limit (RateLimitGuard, an APP_GUARD) runs before every route, the public ones and a
// request with no key included, and a gateway that is stopping refuses before any route; every
// operation can answer both, so it is not the business of each @WaOperation to say so
const EVERY_OPERATION_ERRORS: readonly ErrorCode[] = [
  ErrorCode.RATE_LIMITED,
  ErrorCode.SHUTTING_DOWN
]
// What a 429 and a 503 carry besides the body: the seconds to wait. The one exception is a send job
// that already failed with such a code, answered again later: it has none, so the header is optional
const RETRY_AFTER_HEADERS: NonNullable<ErrorResponse['headers']> = {
  'Retry-After': {
    description: 'Seconds to wait before the request is repeated.',
    schema: { type: 'integer', minimum: 1 }
  }
}

function errorResponses(codes: readonly ErrorCode[]): Record<string, ErrorResponse> {
  const byStatus = new Map<number, ErrorCode[]>()
  for (const code of codes) {
    const status = ERROR_DEFINITIONS[code].status
    byStatus.set(status, [...(byStatus.get(status) ?? []), code])
  }
  return Object.fromEntries(
    [...byStatus].map(([status, group]) => [
      String(status),
      {
        description: group
          .map(code => `**${code}**: ${ERROR_DEFINITIONS[code].meaning}`)
          .join('\n\n'),
        ...((status === TOO_MANY_REQUESTS || status === SERVICE_UNAVAILABLE) && {
          headers: RETRY_AFTER_HEADERS
        }),
        content: { [JSON_MEDIA]: { schema: { $ref: `#/components/schemas/${ERROR_SCHEMA}` } } }
      }
    ])
  )
}

// A @ZodResponse without a `status` is documented as `default`, which a generated client does not read
// as the success. It moves to the status the route answers: the one of @HttpCode, else 201 for a POST
// and 200 for the rest (what Nest answers).
function promoteDefaultResponse(
  operation: Operation,
  { controller, methodName }: RegisteredOperation,
  method: string
): void {
  const fallback = operation.responses['default']
  if (!fallback || Object.keys(operation.responses).some(isSuccess)) return
  const handler: unknown = Reflect.get(Object.getPrototypeOf(controller) as object, methodName)
  const declared: unknown =
    typeof handler === 'function' ? Reflect.getMetadata(HTTP_CODE_METADATA, handler) : undefined
  // only a 2xx @HttpCode is a success
  const status =
    typeof declared === 'number' && isSuccess(String(declared))
      ? declared
      : method === 'post'
        ? 201
        : 200
  operation.responses[String(status)] =
    '$ref' in fallback ? fallback : { ...fallback, description: fallback.description || 'Success' }
  delete operation.responses['default']
}

// Copies what @WaOperation declares into the matching OpenAPI operation, so the document and the
// registry (socket commands, parity, generated docs) cannot say different things
function enrich(operation: Operation, registered: RegisteredOperation, method: string): void {
  const { meta } = registered
  promoteDefaultResponse(operation, registered, method)
  operation.summary = meta.summary
  operation.description = meta.description
  Object.assign(operation, {
    'x-scope': meta.scope,
    'x-wwebjs': meta.wwebjs,
    ...(meta.gateway === true && { 'x-gateway': true }),
    ...(meta.socket && { 'x-socket-command': meta.socket.command })
  })

  const requestBody = operation.requestBody
  if (requestBody && 'content' in requestBody && meta.examples.request !== null) {
    const media = (requestBody.content[JSON_MEDIA] ??= {})
    media.example = meta.examples.request
  }

  const success = Object.keys(operation.responses).find(isSuccess)
  // `null` is an operation with no response body (204, ...): nothing to exemplify
  if (success !== undefined && meta.examples.response !== null) {
    const response = operation.responses[success]
    if (response && !('$ref' in response)) {
      const content = (response.content ??= {})
      const media = (content[JSON_MEDIA] ??= {})
      media.example = meta.examples.response
    }
  }

  // The declared errors win over any 4xx/5xx Nest generated, so an operation lists the codes it can answer
  Object.assign(
    operation.responses,
    errorResponses([...new Set([...meta.errors, ...EVERY_OPERATION_ERRORS])])
  )
}

// `Controller.method` of every route the ApiKeyGuard lets through: @Public() on the method or on
// the class
function publicHandlerKeys(app: INestApplication): Set<string> {
  const discovery = app.get(DiscoveryService, { strict: false })
  const scanner = app.get(MetadataScanner, { strict: false })
  const reflector = app.get(Reflector, { strict: false })
  const keys = new Set<string>()
  for (const wrapper of discovery.getControllers()) {
    const instance: unknown = wrapper.instance
    if (typeof instance !== 'object' || instance === null) continue
    const prototype: unknown = Object.getPrototypeOf(instance)
    if (typeof prototype !== 'object' || prototype === null) continue
    const classIsPublic = reflector.get<boolean | undefined>(IS_PUBLIC_KEY, instance.constructor)
    for (const methodName of scanner.getAllMethodNames(prototype)) {
      const handler: unknown = Reflect.get(prototype, methodName)
      if (typeof handler !== 'function') continue
      if (classIsPublic === true || reflector.get<boolean | undefined>(IS_PUBLIC_KEY, handler)) {
        keys.add(`${instance.constructor.name}.${methodName}`)
      }
    }
  }
  return keys
}

export function buildOpenApiDocument(
  app: INestApplication,
  registry: OperationRegistryService
): OpenAPIObject {
  const operations = new Map(registry.list().map(op => [op.meta.id, op]))
  const idByHandler = new Map(
    registry.list().map(op => [`${op.controller.constructor.name}.${op.methodName}`, op.meta.id])
  )
  const publicKeys = publicHandlerKeys(app)
  const publicOperationIds = new Set<string>()
  const config = new DocumentBuilder()
    .setTitle('wwebjs-gateway')
    .setDescription('REST, webhooks and Socket.IO gateway over whatsapp-web.js')
    .setVersion('1.0.0')
    // Zod writes a nullable field as `type: ['string', 'null']`, which only OpenAPI 3.1 allows
    .setOpenAPIVersion('3.1.0')
    .addApiKey({ type: 'apiKey', in: 'header', name: API_KEY_HEADER }, 'apiKey')
    .addSecurityRequirements('apiKey')
    .build()

  const document = cleanupOpenApiDoc(
    SwaggerModule.createDocument(app, config, {
      // The id of the registry is the operationId, so a client generated from the document keeps it
      operationIdFactory: (controllerKey, methodKey) => {
        const handler = `${controllerKey}.${methodKey}`
        const id = idByHandler.get(handler) ?? handler
        if (publicKeys.has(handler)) publicOperationIds.add(id)
        return id
      }
    })
  )

  document.components ??= {}
  document.components.schemas = {
    ...document.components.schemas,
    [ERROR_SCHEMA]: ERROR_BODY_SCHEMA
  }
  for (const [path, pathItem] of Object.entries(document.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method]
      const registered = operation?.operationId ? operations.get(operation.operationId) : undefined
      if (operation && registered) enrich(operation, registered, method)
      // a route outside the registry (health, metrics) is behind the same global limit; the probes
      // are not refused while the gateway stops, and /ready has a 503 of its own
      else if (operation)
        Object.assign(
          operation.responses,
          errorResponses(PROBE_ROUTES.has(path) ? [ErrorCode.RATE_LIMITED] : EVERY_OPERATION_ERRORS)
        )
      // An empty list overrides the document-wide key requirement: no credential is asked for
      if (operation?.operationId && publicOperationIds.has(operation.operationId)) {
        operation.security = []
      }
    }
  }
  return document
}

// Swagger UI at /docs and the raw document at /docs/json (public, so only mounted when ENABLE_DOCS is true)
export function setupDocs(app: INestApplication, config: Pick<AppConfig, 'ENABLE_DOCS'>): void {
  if (!config.ENABLE_DOCS) return
  // A factory, so the document is built on the first request: the registry scans the controllers on
  // module init, which has not run yet when main.ts calls this before listen()
  const document = (): OpenAPIObject => buildOpenApiDocument(app, app.get(OperationRegistryService))
  SwaggerModule.setup(DOCS_PATH, app, document, {
    jsonDocumentUrl: DOCS_JSON_PATH,
    raw: ['json'],
    customSiteTitle: 'wwebjs-gateway'
  })
}
