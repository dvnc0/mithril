import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const NEW_KEY = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes']

export type Certificates = { ca: string; cert: string; key: string }

/**
 * Makes a throwaway authority and one certificate for the given hosts. The authority's key is deleted
 * before this returns, so nothing else can ever be signed with it.
 */
export async function createCertificates(hosts: string[]): Promise<Certificates> {
  const dir = await mkdtemp(join(tmpdir(), 'mithril-ca-'))
  const file = (name: string) => join(dir, name)
  try {
    const extensions = [
      `subjectAltName=${hosts.map((host) => `DNS:${host}`).join(',')}`,
      'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature',
      'extendedKeyUsage=serverAuth',
      'authorityKeyIdentifier=keyid',
    ]
    await writeFile(file('leaf.ext'), extensions.join('\n'))
    await run('openssl', [
      'req', '-x509', ...NEW_KEY, '-keyout', file('ca.key'), '-out', file('ca.crt'), '-days', '30',
      '-subj', '/CN=Mithril bot proxy', '-addext', 'keyUsage=critical,keyCertSign',
    ])
    await run('openssl', ['req', ...NEW_KEY, '-keyout', file('leaf.key'), '-out', file('leaf.csr'), '-subj', '/CN=Mithril'])
    await run('openssl', [
      'x509', '-req', '-in', file('leaf.csr'), '-CA', file('ca.crt'), '-CAkey', file('ca.key'), '-CAcreateserial',
      '-days', '30', '-extfile', file('leaf.ext'), '-out', file('leaf.crt'),
    ])
    const [ca, cert, key] = await Promise.all(['ca.crt', 'leaf.crt', 'leaf.key'].map((name) => readFile(file(name), 'utf8')))
    return { ca: ca ?? '', cert: cert ?? '', key: key ?? '' }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
