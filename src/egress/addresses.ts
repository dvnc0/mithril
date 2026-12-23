import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { BlockList, connect, isIPv6, type Socket } from 'node:net'
import { networkInterfaces } from 'node:os'

const PRIVATE_V4: [string, number][] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]
/** Ranges inside global unicast space that can embed or tunnel to other addresses. */
const SPECIAL_V6: [string, number][] = [['2001::', 32], ['2001:db8::', 32], ['2002::', 16]]

const blocked = new BlockList()
for (const [address, prefix] of PRIVATE_V4) blocked.addSubnet(address, prefix, 'ipv4')
for (const [address, prefix] of SPECIAL_V6) blocked.addSubnet(address, prefix, 'ipv6')

const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

/** True for addresses on the public internet: not this machine, the local network, or cloud metadata. */
export function isPublicAddress(address: string): boolean {
  const family = isIPv6(address) ? 'ipv6' : 'ipv4'
  if (family === 'ipv6' && !globalV6.check(address, 'ipv6')) return false
  return !blocked.check(address, family) && !onLocalNetwork(address, family)
}

/** This machine and its neighbours can also have public addresses, especially with IPv6. */
function onLocalNetwork(address: string, family: 'ipv4' | 'ipv6'): boolean {
  const local = new BlockList()
  for (const { cidr } of Object.values(networkInterfaces()).flatMap((entries) => entries ?? [])) {
    const [network, prefix] = cidr?.split('/') ?? []
    if (network && prefix) local.addSubnet(network, Number(prefix), isIPv6(network) ? 'ipv6' : 'ipv4')
  }
  return local.check(address, family)
}

export class BlockedAddressError extends Error {}

/** Connects to a public host. The address that was checked is the one used, so DNS cannot change in between. */
export async function dialPublic(
  host: string, port: number, resolveHost: (host: string) => Promise<LookupAddress[]> = (name) => lookup(name, { all: true }),
): Promise<Socket> {
  const addresses = await resolveHost(host)
  if (addresses.length === 0 || !addresses.every(({ address }) => isPublicAddress(address))) {
    throw new BlockedAddressError(`${host} is on a private network`)
  }
  return new Promise((resolve, reject) => {
    const socket = connect({
      host,
      port,
      autoSelectFamily: true,
      lookup: (_host, _options, callback) => callback(null, addresses),
    })
    const timer = setTimeout(() => socket.destroy(new Error(`Connecting to ${host} timed out`)), 20_000)
    socket.once('error', reject)
    socket.once('close', () => clearTimeout(timer))
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.off('error', reject)
      resolve(socket)
    })
  })
}
