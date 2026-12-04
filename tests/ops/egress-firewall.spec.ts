import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env as processEnv } from 'node:process'

import { parse } from 'yaml'

import { BLOCKED_IPV4_RANGES, METADATA_IPV4_RANGES } from '../../src/common/lib/ssrf.js'

// deploy/egress-firewall.sh with a fake iptables: which rules it would load and what it refuses. What
// the rules do to packets is tried by scripts/smoke-egress.sh, which needs Docker.
const SCRIPT = join(process.cwd(), 'deploy/egress-firewall.sh')
const read = (path: string): string => readFileSync(join(process.cwd(), path), 'utf8')
const script = read('deploy/egress-firewall.sh')

function listOf(name: string): string[] {
  const block = new RegExp(`^${name}=\\(\\n([\\s\\S]*?)\\n\\)`, 'm').exec(script)?.[1] ?? ''
  return block.split('\n').map(line => line.trim())
}

describe('the ranges deploy/egress-firewall.sh closes', () => {
  const metadata = listOf('metadata_ranges')
  const sorted = (ranges: readonly string[]): string[] => [...new Set(ranges)].sort()

  it('are exactly the IPv4 ranges the SSRF guard refuses', () => {
    expect(sorted([...metadata, ...listOf('private_ranges')])).toEqual(sorted(BLOCKED_IPV4_RANGES))
  })

  // What is in this list no setting opens: it must not lose an address the guard never allows
  it('keep apart exactly the metadata ranges of the guard', () => {
    expect(sorted(metadata)).toEqual(sorted(METADATA_IPV4_RANGES))
  })
})

describe('deploy/egress-firewall.sh with a fake iptables', () => {
  let dir: string

  // Functions that bash reads before the script, not fake programs: macOS checks every new executable
  // the first time it runs, one at a time for the whole machine, which slows every spec that runs a
  // script. Every call is written down; what is loaded through iptables-restore is kept
  const FAKES = ['iptables', 'ip6tables']
    .map(
      tool => `${tool}() { echo "${tool} $*" >>"$FAKE_DIR/calls"; }
${tool}-restore() { cat >>"$FAKE_DIR/${tool}.loaded"; }`
    )
    .join('\n')

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'egress-'))
    writeFileSync(join(dir, 'fakes.sh'), FAKES)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function run(variables: Record<string, string>): Promise<{ code: number; stderr: string }> {
    const environment = {
      PATH: processEnv['PATH'],
      BASH_ENV: join(dir, 'fakes.sh'),
      FAKE_DIR: dir,
      // Never the files of this machine
      EGRESS_ENV_FILE: join(dir, 'egress.env'),
      EGRESS_RESOLV_CONF: join(dir, 'resolv.conf'),
      EGRESS_STUB_RESOLV_CONF: join(dir, 'stub-resolv.conf'),
      ...variables
    }
    return new Promise(resolve => {
      execFile(
        'bash',
        [SCRIPT, 'apply'],
        { env: environment, timeout: 20_000 },
        (error, _, stderr) => {
          resolve({ code: error === null ? 0 : Number(error.code), stderr })
        }
      )
    })
  }

  const forwarded = (): string[] =>
    readFileSync(join(dir, 'iptables.loaded'), 'utf8')
      .split('\n')
      .filter(line => line.startsWith('-A GW-EGRESS '))
      .map(line => line.slice('-A GW-EGRESS '.length))

  it('opens the resolver and what is allowed, and closes the metadata addresses before that', async () => {
    const result = await run({ EGRESS_DNS: '10.0.0.2', EGRESS_ALLOW: '10.1.0.5:8080 10.2.0.0/24' })

    expect(result.code).toBe(0)
    const rules = forwarded()
    const at = (rule: string): number => rules.indexOf(rule)
    expect(at('-d 10.0.0.2 -p udp -m udp --dport 53 -j RETURN')).toBeGreaterThan(-1)
    expect(at('-d 169.254.0.0/16 -j REJECT')).toBeGreaterThan(-1)
    expect(at('-d 10.1.0.5 -p tcp -m tcp --dport 8080 -j RETURN')).toBeGreaterThan(
      at('-d 169.254.0.0/16 -j REJECT')
    )
    expect(at('-d 10.2.0.0/24 -j RETURN')).toBeLessThan(at('-d 10.0.0.0/8 -j REJECT'))
    expect(readFileSync(join(dir, 'ip6tables.loaded'), 'utf8')).toContain('-A GW-EGRESS -j REJECT')
  })

  const resolversOf = (rules: string[]): string[] =>
    rules.flatMap(rule => /^-d (\S+) -p udp -m udp --dport 53 /.exec(rule)?.[1] ?? [])

  it('takes its settings from the file of the server, so a run by hand applies what boot does', async () => {
    writeFileSync(
      join(dir, 'egress.env'),
      '# the settings of this server\nEGRESS_DNS=10.0.0.2\n\nEGRESS_ALLOW="10.1.0.5:8080 10.2.0.0/24"\n'
    )

    const result = await run({})

    expect(result.code).toBe(0)
    expect(resolversOf(forwarded())).toEqual(['10.0.0.2'])
    expect(forwarded()).toContain('-d 10.2.0.0/24 -j RETURN')
  })

  it('lets a variable of the run win over the file', async () => {
    writeFileSync(join(dir, 'egress.env'), 'EGRESS_ALLOW=10.2.0.0/24\n')

    const result = await run({ EGRESS_DNS: '10.0.0.2', EGRESS_ALLOW: '' })

    expect(result.code).toBe(0)
    expect(forwarded()).not.toContain('-d 10.2.0.0/24 -j RETURN')
  })

  it('refuses a line of the file it does not know, before a rule changes', async () => {
    writeFileSync(join(dir, 'egress.env'), 'EGRESS_ALOW=10.2.0.0/24\n')

    const result = await run({})

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('EGRESS_ALOW')
    expect(existsSync(join(dir, 'calls'))).toBe(false)
  })

  // As Docker chooses what the containers ask
  it.each([
    ['nameserver 10.0.0.53\n', ['10.0.0.53']],
    ['nameserver 127.0.0.53\n', ['10.9.0.1']]
  ])('opens the resolvers of %j', async (conf, expected) => {
    writeFileSync(join(dir, 'resolv.conf'), conf)
    writeFileSync(join(dir, 'stub-resolv.conf'), 'nameserver 10.9.0.1\n')

    const result = await run({})

    expect(result.code).toBe(0)
    expect(resolversOf(forwarded())).toEqual(expected)
  })

  it.each([
    ['EGRESS_ALLOW', '010.0.0.5'],
    ['EGRESS_DNS', '10.0.0.02'],
    ['EGRESS_ALLOW', '10.0.0.0/0'],
    ['EGRESS_ALLOW', '10.0.0.0/7'],
    ['EGRESS_ALLOW', '10.0.0.5:0'],
    ['EGRESS_ALLOW', '10.0.0.5:70000'],
    ['EGRESS_ALLOW', '10.0.0.5:'],
    ['EGRESS_ALLOW', '10.0.0.999'],
    ['EGRESS_ALLOW', 'bot.internal:80'],
    ['EGRESS_ALLOW', '10.0.0.5 -j ACCEPT'],
    ['EGRESS_DNS', 'resolver.internal'],
    ['EGRESS_DNS', '10.0.0.2/8']
  ])('refuses %s="%s" before a rule changes', async (name, value) => {
    const result = await run({ EGRESS_DNS: '10.0.0.2', [name]: value })

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain(name)
    expect(existsSync(join(dir, 'calls'))).toBe(false)
    expect(existsSync(join(dir, 'iptables.loaded'))).toBe(false)
  })
})

describe('the files that go with the firewall', () => {
  interface Networks {
    networks: Record<string, { driver_opts?: Record<string, string>; enable_ipv6?: boolean }>
  }
  const networks = (parse(read('docker-compose.prod.yml'), { merge: true }) as Networks).networks

  it.each([
    ['edge', 'EGRESS_EDGE_IF', 'GATEWAY_EDGE_BRIDGE'],
    ['backend', 'EGRESS_BACKEND_IF', 'GATEWAY_BACKEND_BRIDGE']
  ])('filters the bridge production gives the %s network', (network, setting, variable) => {
    const name = new RegExp(`\\$\\{${setting}:-([\\w-]+)\\}`).exec(script)?.[1] ?? ''

    expect(name.length).toBeGreaterThan(0)
    expect(name.length).toBeLessThanOrEqual(15)
    expect(networks[network]?.driver_opts?.['com.docker.network.bridge.name']).toBe(
      `\${${variable}:-${name}}`
    )
    expect(networks[network]?.enable_ipv6).toBe(false)
  })

  it('puts the rules in place before Docker starts, and holds Docker back when it cannot', () => {
    const unit = read('deploy/egress-firewall.service')

    expect(unit).toContain('Before=docker.service')
    expect(unit).toContain('RequiredBy=docker.service')
    // A copy that root owns, never a script the account of the checkout can write
    expect(unit).toContain('ExecStart=/usr/local/sbin/wwebjs-egress-firewall apply')
    // A changed setting is applied by a reload: a restart of this unit would restart Docker
    expect(unit).toContain('ExecReload=/usr/local/sbin/wwebjs-egress-firewall apply')
  })
})
