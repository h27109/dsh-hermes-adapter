import { BlockList, isIP } from 'node:net'

export const networkModes = Object.freeze(['loopback', 'lan', 'tailscale', 'proxy'])

const loopback = new BlockList()
loopback.addSubnet('127.0.0.0', 8, 'ipv4')
loopback.addAddress('::1', 'ipv6')

const lan = new BlockList()
lan.addSubnet('10.0.0.0', 8, 'ipv4')
lan.addSubnet('172.16.0.0', 12, 'ipv4')
lan.addSubnet('192.168.0.0', 16, 'ipv4')
lan.addSubnet('fc00::', 7, 'ipv6')

const tailscale = new BlockList()
tailscale.addSubnet('100.64.0.0', 10, 'ipv4')
tailscale.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6')

function inSubnet(host, addresses) {
  const family = isIP(host)
  return Boolean(family && addresses.check(host, family === 4 ? 'ipv4' : 'ipv6'))
}

function parseOrigin(value) {
  if (!value) return undefined
  if (typeof value !== 'string' || !URL.canParse(value)) throw new TypeError('publicUrl must be an HTTP or HTTPS URL')
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new TypeError('publicUrl must be an HTTP or HTTPS origin without credentials, path, query or fragment')
  }
  return url.origin
}

/** Resolve an explicit listener scope and optional client-facing origin. */
export function resolveNetwork({ networkMode, host = '127.0.0.1', port = 9132, publicUrl } = {}) {
  const origin = parseOrigin(publicUrl)
  // Existing configurations use a loopback listener and an optional publicUrl.
  const mode = networkMode ?? (origin ? 'proxy' : 'loopback')
  if (!networkModes.includes(mode)) throw new TypeError('Unknown Hermes networkMode')
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError('Invalid Hermes listener port')
  if (typeof host !== 'string') throw new TypeError('Invalid Hermes listener host')
  const listenHost = host === 'localhost' ? '127.0.0.1' : host
  const isLoopback = inSubnet(listenHost, loopback)
  if (mode === 'loopback' || mode === 'proxy') {
    if (!isLoopback) throw new TypeError(`${mode} mode requires a loopback address`)
    if (mode === 'proxy' && !origin) throw new TypeError('proxy mode requires publicUrl')
    if (mode === 'loopback' && origin) throw new TypeError('Use proxy mode with a publicUrl')
  } else if (mode === 'lan') {
    if (inSubnet(listenHost, tailscale) || !inSubnet(listenHost, lan)) throw new TypeError('lan mode requires a specific private LAN IP address')
  } else if (!inSubnet(listenHost, tailscale)) {
    throw new TypeError('tailscale mode requires a specific Tailscale IP address')
  }
  if ((mode === 'lan' || mode === 'tailscale') && origin && new URL(origin).protocol !== 'http:') {
    throw new TypeError('Direct listeners use HTTP; use proxy mode for an HTTPS publicUrl')
  }
  return { mode, host: listenHost, port, origin }
}

/** Accept an exact configured origin or the actual bound HTTP origin. */
export function matchesNetworkOrigin(request, address, network) {
  const { origin, host } = request.headers
  if (origin === undefined) return true // The native Android client need not send Origin.
  if (typeof origin !== 'string' || typeof host !== 'string') return false
  const parsed = URL.parse(origin)
  if (!parsed || parsed.origin !== origin || !['http:', 'https:'].includes(parsed.protocol)) return false

  const bound = address.family === 'IPv6' ? `[${address.address}]` : address.address
  const localAuthority = new URL(`http://${bound}:${address.port}`).host
  const authorities = new Set([localAuthority])
  if (network.mode === 'loopback' || network.mode === 'proxy') {
    authorities.add(new URL(`http://localhost:${address.port}`).host)
  }
  const authority = host.toLowerCase()
  if (network.origin === origin) return authority === parsed.host || authorities.has(authority)
  return parsed.protocol === 'http:' && parsed.host === authority && authorities.has(authority)
}
