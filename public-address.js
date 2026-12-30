import { isIPv4, isIPv6 } from "node:net";

// Ranges from the IANA special-purpose address registry that are not ordinary public hosts.
const BLOCKED_IPV4 = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay (deprecated)
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4] // reserved, broadcast
];

const LOCAL_NAMES = ["localhost", "localdomain", "local", "internal", "home.arpa"];

/** True only for an IP address of a public host. Anything that is not a plain IP address counts as not public. */
export function isPublicAddress(address) {
  if (isIPv4(address)) return isPublicIpv4(ipv4ToNumber(address));
  if (isIPv6(address)) return isPublicIpv6(ipv6ToGroups(address));
  return false;
}

/** True for names that always mean this machine or the local network. */
export function isLocalHostname(hostname) {
  const name = hostname.toLowerCase().replace(/\.+$/, "");
  return name === "" || LOCAL_NAMES.some((local) => name === local || name.endsWith(`.${local}`));
}

function isPublicIpv4(value) {
  return !BLOCKED_IPV4.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    return Math.floor(value / size) === Math.floor(ipv4ToNumber(base) / size);
  });
}

function isPublicIpv6(groups) {
  const [a, b] = groups;
  const embeddedIpv4 = groups[6] * 0x10000 + groups[7];
  const startsWith = (...prefix) => prefix.every((group, index) => groups[index] === group);

  // IPv4-mapped (::ffff:0:0/96) and NAT64 (64:ff9b::/96) addresses lead to the IPv4 address inside them.
  if (startsWith(0, 0, 0, 0, 0, 0xffff) || startsWith(0x64, 0xff9b, 0, 0, 0, 0)) return isPublicIpv4(embeddedIpv4);

  // Public hosts are only in 2000::/3. That leaves out ::, ::1, fc00::/7, fe80::/10 and ff00::/8.
  if (a < 0x2000 || a > 0x3fff) return false;
  if (a === 0x2001 && b < 0x0200) return false; // 2001::/23 protocol assignments, Teredo
  if (a === 0x2001 && b === 0x0db8) return false; // documentation
  if (a === 0x2002) return false; // 6to4, carries an IPv4 address
  if (a === 0x3fff && b < 0x1000) return false; // documentation
  return true;
}

function ipv4ToNumber(address) {
  return address.split(".").reduce((value, part) => value * 256 + Number(part), 0);
}

// Expects a valid IPv6 address; returns its eight 16-bit groups.
function ipv6ToGroups(address) {
  const plain = address.split("%")[0].replace(/\d+\.\d+\.\d+\.\d+$/, (ipv4) => {
    const value = ipv4ToNumber(ipv4);
    return `${Math.floor(value / 0x10000).toString(16)}:${(value % 0x10000).toString(16)}`;
  });
  const [head, tail] = plain.split("::").map((side) => (side ? side.split(":").map((group) => parseInt(group, 16)) : []));
  if (!tail) return head;
  return [...head, ...new Array(8 - head.length - tail.length).fill(0), ...tail];
}
