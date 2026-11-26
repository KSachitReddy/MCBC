// Robin must never join public servers. Allowed: names listed in config/mesh.json bot.allowedHosts,
// and hosts that resolve only to loopback, private LAN, link-local or Tailscale (100.64.0.0/10) addresses.
import dns from 'dns/promises';
import net from 'net';
import { loadMeshConfig } from '../router/router.js';

function privateV4(ip) {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

function privateV6(ip) {
  const x = ip.toLowerCase();
  if (x.startsWith('::ffff:')) return privateV4(x.slice(7));
  return x === '::1' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe80') || x.startsWith('fd7a:115c:a1e0'); // last = Tailscale
}

export async function checkHost(host) {
  let allowed = [];
  try { allowed = loadMeshConfig().bot?.allowedHosts || []; } catch {}
  const h = String(host || '').trim().toLowerCase();
  if (allowed.map((x) => x.toLowerCase()).includes(h)) return { ok: true };
  let ips;
  if (net.isIP(h)) ips = [h];
  else {
    try { ips = (await dns.lookup(h, { all: true })).map((r) => r.address); } catch (e) { return { ok: false, reason: `cannot resolve ${h} (${e.code})` }; }
  }
  const pub = ips.filter((ip) => !(net.isIPv4(ip) ? privateV4(ip) : privateV6(ip)));
  if (pub.length) return { ok: false, reason: `${h} is a public address (${pub[0]}). Robin only joins local, LAN or Tailscale servers. If this is your own server, add "${h}" to bot.allowedHosts in config/mesh.json.` };
  return { ok: true };
}
