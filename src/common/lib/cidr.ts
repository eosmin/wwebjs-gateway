import { BlockList, isIP } from 'node:net'

export type Family = 'ipv4' | 'ipv6'

export interface Network {
  network: string
  family: Family
  prefix?: number
}

const MAX_PREFIX = { ipv4: 32, ipv6: 128 } as const

// ::ffff:0:0/96, the IPv6 spelling of every IPv4 address
const MAPPED_PREFIX = 96
const mappedBlock = new BlockList()
mappedBlock.addSubnet('::ffff:0:0', MAPPED_PREFIX, 'ipv6')

// Splits an address or an address/prefix into its parts, or null when it is neither
export function parseNetwork(entry: string): Network | null {
  const [network = '', prefixText, ...extra] = entry.split('/')
  const family = isIP(network) === 4 ? 'ipv4' : isIP(network) === 6 ? 'ipv6' : null
  if (family === null) return null
  if (prefixText === undefined && extra.length === 0) return { network, family }
  const prefix = /^\d{1,3}$/.test(prefixText ?? '') ? Number(prefixText) : NaN
  if (extra.length > 0 || !(prefix <= MAX_PREFIX[family])) return null
  return { network, family, prefix }
}

// Which addresses an entry names, and how many bits of them it fixes. An IPv6 entry that stays inside
// the mapped block names IPv4 addresses (::ffff:10.0.0.0/104 is 10.0.0.0/8).
export function addressRange({ network, family, prefix }: Network): {
  family: Family
  prefix: number
} {
  const bits = prefix ?? MAX_PREFIX[family]
  if (family === 'ipv6' && bits >= MAPPED_PREFIX && mappedBlock.check(network, 'ipv6')) {
    return { family: 'ipv4', prefix: bits - MAPPED_PREFIX }
  }
  return { family, prefix: bits }
}

export function isValidCidr(entry: string): boolean {
  return !entry.includes('%') && parseNetwork(entry) !== null
}

// One list per family: a single BlockList matches an IPv4 address against any IPv6 rule that spans
// the mapped block, so `::/1` would let in every IPv4 address
export type AddressList = Readonly<Record<Family, BlockList>>

// An entry that is not a valid address or CIDR matches nothing, so a corrupt list only ever denies
export function buildCidrList(entries: readonly string[]): AddressList {
  const list = { ipv4: new BlockList(), ipv6: new BlockList() }
  for (const entry of entries) {
    const parsed = isValidCidr(entry) ? parseNetwork(entry) : null
    if (parsed === null) continue
    const target = list[addressRange(parsed).family]
    if (parsed.prefix === undefined) target.addAddress(parsed.network, parsed.family)
    else target.addSubnet(parsed.network, parsed.prefix, parsed.family)
  }
  return list
}

// An IPv4-mapped IPv6 address (::ffff:10.0.0.1) is its IPv4 address. An address that does not parse
// is never inside the list.
export function ipInList(list: AddressList, address: string): boolean {
  const version = isIP(address)
  if (version === 0) return false
  const family = version === 4 ? 'ipv4' : 'ipv6'
  const isIpv4 = version === 4 || mappedBlock.check(address, 'ipv6')
  return list[isIpv4 ? 'ipv4' : 'ipv6'].check(address, family)
}
