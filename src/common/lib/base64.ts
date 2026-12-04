// What the shape of a base64 text is, for texts of any size. They are not matched with one expression
// that repeats a class over the whole text: when V8 runs without regular expression optimizations,
// which a long-running process ends up doing, such a repetition keeps one backtracking entry for every
// character and a few MiB end in `RangeError: Maximum call stack size exceeded`. Looking for the
// first character that does not belong keeps nothing, whatever the size.

const OUTSIDE_STANDARD = /[^A-Za-z0-9+/]/g
// Plain, URL-safe or line-broken (MIME)
const OUTSIDE_ANY_ALPHABET = /[^A-Za-z0-9+/_\r\n-]/g

const DATA_SCHEME = 'data:'
const BASE64_MARK = ';base64,'

// The `=` a base64 text ends with
export function base64Padding(text: string): number {
  return text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0
}

// From `from` to the end: at least one character of the alphabet and up to two `=`
function isPaddedRun(text: string, from: number, outside: RegExp): boolean {
  const end = text.length - base64Padding(text)
  if (end <= from) return false
  outside.lastIndex = from
  return (outside.exec(text)?.index ?? text.length) === end
}

// Where the base64 starts: after the first comma of a `data:...;base64,` prefix, else at the start
function afterDataPrefix(text: string): number {
  if (!text.startsWith(DATA_SCHEME)) return 0
  const comma = text.indexOf(',', DATA_SCHEME.length)
  const mark = comma - BASE64_MARK.length + 1
  return mark >= DATA_SCHEME.length && text.startsWith(BASE64_MARK, mark) ? comma + 1 : 0
}

// The standard alphabet and its padding, nothing else. The length is for the caller to check
export function isBase64(text: string): boolean {
  return isPaddedRun(text, 0, OUTSIDE_STANDARD)
}

// A text that is a blob of bytes in any of the ways base64 travels, with or without a data URI prefix
export function isBase64Blob(text: string): boolean {
  return isPaddedRun(text, afterDataPrefix(text), OUTSIDE_ANY_ALPHABET)
}
