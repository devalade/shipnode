import { isIP } from 'node:net';

const IPV4_REGEX = /^([0-9]{1,3}\.){3}[0-9]{1,3}$/;
const HOSTNAME_LABEL_REGEX = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

export function isIPv6(input: string): boolean {
  return isIP(input) === 6;
}

export function hostForUrl(host: string): string {
  return isIPv6(host) ? `[${host}]` : host;
}

export function hostForRsync(host: string): string {
  return isIPv6(host) ? `[${host}]` : host;
}

export function isValidIpOrHostname(input: string): boolean {
  if (!input) return false;

  if (isIPv6(input)) return true;

  if (IPV4_REGEX.test(input)) {
    const octets = input.split('.').map(Number);
    return octets.every((o) => o >= 0 && o <= 255);
  }

  const labels = input.split('.');
  if (labels.length < 1) return false;
  if (!labels.every((label) => HOSTNAME_LABEL_REGEX.test(label))) return false;

  const hasLetter = labels.some((label) => /[a-zA-Z]/.test(label));
  return hasLetter;
}

export function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function isValidDomain(domain: string): boolean {
  if (!domain) return true;
  if (/^https?:\/\//.test(domain)) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  return labels.every((label) => HOSTNAME_LABEL_REGEX.test(label));
}

export function isValidPm2Name(name: string): boolean {
  if (!name) return false;
  if (name.length > 64) return false;
  return /^[a-zA-Z0-9_-]+$/.test(name);
}
