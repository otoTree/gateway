import { isIP } from "node:net";

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

export function ipAllowed(ip: string, allowlist: string[]): boolean {
  if (allowlist.length === 0) return true;
  const cleanIp = ip.replace(/^::ffff:/, "");
  return allowlist.some((entry) => {
    if (entry === cleanIp) return true;
    if (!entry.includes("/")) return false;
    const [range, bitsRaw] = entry.split("/");
    const bits = Number(bitsRaw);
    if (isIP(cleanIp) !== 4 || isIP(range) !== 4 || !Number.isInteger(bits)) return false;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (ipv4ToInt(cleanIp) & mask) === (ipv4ToInt(range) & mask);
  });
}
