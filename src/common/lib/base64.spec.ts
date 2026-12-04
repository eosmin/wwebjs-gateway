import { isBase64, isBase64Blob } from './base64.js'

// The expressions these checks replace: they stay here, on small texts, as the definition of what
// must be accepted and refused
const STANDARD = /^[A-Za-z0-9+/]+={0,2}$/
const BLOB = /^(?:data:[^,]*;base64,)?[A-Za-z0-9+/_\r\n-]+={0,2}$/

// One of each kind of character either expression tells apart, plus some neither takes
const CHARACTERS = ['A', 'z', '9', '+', '/', '=', '_', '-', '\r', '\n', ' ', '!', ',', ':', 'é']

function everyText(length: number): string[] {
  if (length === 0) return ['']
  return everyText(length - 1).flatMap(text => CHARACTERS.map(character => text + character))
}

// Pieces of a data URI, whole and broken
const PIECES = [
  '',
  'data:',
  'DATA:',
  'image/png',
  ';base64',
  ';base64,',
  'base64,',
  ';',
  ',',
  'QUJD',
  '_-',
  '\r\n',
  '=',
  '==',
  '===',
  ' '
]

const combinations = (length: number): string[] =>
  length === 0 ? [''] : combinations(length - 1).flatMap(text => PIECES.map(piece => text + piece))

const disagreements = (
  texts: string[],
  check: (text: string) => boolean,
  expression: RegExp
): string[] => texts.filter(text => check(text) !== expression.test(text))

describe('base64 shape', () => {
  const short = [0, 1, 2, 3, 4].flatMap(everyText)
  const prefixed = [1, 2, 3, 4].flatMap(combinations)

  it.each([
    ['isBase64', isBase64, STANDARD],
    ['isBase64Blob', isBase64Blob, BLOB]
  ])('%s answers as the expression it replaces', (_name, check, expression) => {
    expect(disagreements(short, check, expression)).toEqual([])
    expect(disagreements(prefixed, check, expression)).toEqual([])
    // Both answers are among the texts, or the comparison would prove little
    expect(new Set(prefixed.map(check))).toEqual(new Set([true, false]))
  })

  it('does not carry the position of one check into the next', () => {
    expect(isBase64('AAAAAAAA!')).toBe(false)
    expect(isBase64('AA!A')).toBe(false)
    expect(isBase64('AAAA')).toBe(true)
  })
})
