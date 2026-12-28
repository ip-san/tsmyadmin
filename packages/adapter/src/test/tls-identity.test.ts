import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net, { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ConnectionConfig } from '../types.ts'
import { probe } from './tls-probe.ts'

/**
 * Whom the drivers believe. The certificate is checked partly inside mysql2 and the runtime (for an IP address, mysql2
 * passes no server name, which is why the adapter refuses one), so an update of either could loosen it without a line changing here. A stand-in server
 * offers TLS with a certificate and turns down whatever login follows: a client that sends one has believed it.
 *
 * Vitest runs on Node and the product on Bun, whose TLS is another implementation: each case runs on both.
 */

const dir = mkdtempSync(path.join(tmpdir(), 'tsmy-tls-'))
const at = (name: string) => path.join(dir, name)
const read = (name: string) => readFileSync(at(name), 'utf8')
const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' })

function makeCa(name: string) {
  const subject = ['-subj', `/CN=${name}`, '-days', '2']
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.pem`, ...subject)
}

function makeCertificate(name: string, altName: string) {
  writeFileSync(at(`${name}.ext`), `subjectAltName=${altName}`)
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', '/CN=db')
  const signer = ['-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2']
  openssl('x509', '-req', '-in', `${name}.csr`, ...signer, '-extfile', `${name}.ext`, '-out', `${name}.pem`)
}

const packet = (seq: number, body: Buffer) => Buffer.concat([Buffer.from([body.length, 0, 0, seq]), body])
/** MySQL's greeting (protocol 10), offering TLS and caching_sha2_password. */
const MYSQL_GREETING = packet(
  0,
  Buffer.concat([
    Buffer.from('\x0a8.4.0\0'),
    Buffer.from([1, 0, 0, 0]),
    Buffer.from('12345678\0'),
    Buffer.from([0x00, 0x8a, 0x2d, 0x02, 0x00, 0x08, 0x00, 21]),
    Buffer.alloc(10),
    Buffer.from('123456789012\0caching_sha2_password\0'),
  ])
)
const MYSQL_DENIED = packet(3, Buffer.concat([Buffer.from([0xff, 0x15, 0x04]), Buffer.from('#28000denied')]))
const PG_DENIED = (() => {
  const fields = Buffer.from('SFATAL\0C28P01\0Mdenied\0\0')
  const length = Buffer.alloc(4)
  length.writeInt32BE(fields.length + 4)
  return Buffer.concat([Buffer.from('E'), length, fields])
})()
const WIRE = {
  // The length of the client's request for TLS, and what the server says before and after it.
  mysql: { request: 36, greeting: MYSQL_GREETING, go: null, denied: MYSQL_DENIED },
  postgres: { request: 8, greeting: null, go: Buffer.from('S'), denied: PG_DENIED },
}
type Dialect = keyof typeof WIRE

const servers: net.Server[] = []
const listen = async (server: net.Server) => {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

async function standIn(dialect: Dialect, certificate: string) {
  const wire = WIRE[dialect]
  const seen = { logins: 0 }
  const inner = tls.createServer({ key: read(`${certificate}.key`), cert: read(`${certificate}.pem`) }, (socket) => {
    socket.on('error', () => undefined)
    socket.once('data', () => {
      seen.logins++
      socket.end(wire.denied)
    })
  })
  inner.on('tlsClientError', () => undefined)
  const innerPort = await listen(inner)
  const port = await listen(
    net.createServer((client) => {
      client.on('error', () => undefined)
      if (wire.greeting) client.write(wire.greeting)
      let head = Buffer.alloc(0)
      const onData = (chunk: Buffer) => {
        head = Buffer.concat([head, chunk])
        if (head.length < wire.request) return
        client.off('data', onData)
        client.pause()
        const upstream = net.connect(innerPort, '127.0.0.1')
        upstream.on('error', () => client.destroy())
        // The start of the handshake may have arrived with the request.
        upstream.write(head.subarray(wire.request))
        if (wire.go) client.write(wire.go)
        client.pipe(upstream).pipe(client)
      }
      client.on('data', onData)
    })
  )
  return { port, seen }
}

const onBun = async (config: ConnectionConfig) => {
  const script = path.join(import.meta.dirname, 'tls-probe.ts')
  const { stdout } = await promisify(execFile)('bun', [script, JSON.stringify(config)], { timeout: 20_000 })
  return stdout.trim()
}

beforeAll(() => {
  makeCa('ca')
  makeCa('other')
  makeCertificate('name', 'DNS:localhost')
  makeCertificate('address', 'IP:127.0.0.1')
}, 30_000)
afterAll(() => {
  for (const s of servers) s.close()
  rmSync(dir, { recursive: true })
})

const runtimes = [
  { runtime: 'Node', run: probe },
  { runtime: 'Bun', run: onBun },
]
const cases = (['mysql', 'postgres'] as const).flatMap((dialect) => runtimes.map((r) => ({ dialect, ...r })))

describe.each(cases)('the server a certificate is believed for ($dialect on $runtime)', ({ dialect, run }) => {
  it.each([
    ['localhost', 'name', 'ca', true],
    // PostgreSQL only: with mysql2 the check for an address depends on the runtime, so none is made and none passes.
    ['127.0.0.1', 'address', 'ca', dialect === 'postgres'],
    // Reached by address, a certificate for "localhost" proves nothing (Node 22 and 24 took it, through mysql2).
    ['127.0.0.1', 'name', 'ca', false],
    ['localhost', 'address', 'ca', false],
    ['localhost', 'name', 'other', false],
  ])(
    '%s, certificate by %s, trusting %s: %s',
    async (host, certificate, ca, believed) => {
      const { port, seen } = await standIn(dialect, certificate)
      const code = await run({ dialect, host, port, user: 'u', password: 'p', tls: { ca: read(`${ca}.pem`) } })
      expect({ code, logins: seen.logins }).toEqual(
        believed ? { code: 'AUTH_FAILED', logins: 1 } : { code: 'DB_TLS_FAILED', logins: 0 }
      )
    },
    25_000
  )
})
