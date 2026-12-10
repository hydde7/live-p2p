const decimal = new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const integer = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 });

export const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

export const formatSeconds = (ms: number): string => `${decimal.format(ms / 1000)} s`;

export const formatMs = (ms: number): string => `${integer.format(Math.round(ms))} ms`;

export const formatMbps = (bitsPerSecond: number): string => `${decimal.format(bitsPerSecond / 1_000_000)} Mbps`;

export const formatCount = (value: number): string => integer.format(value);

export function cleanLabel(value: string, maxLength: number): string {
  const stripped = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(stripped).slice(0, maxLength).join('');
}

export const normalizeNetworkName = (value: string): string => cleanLabel(value, 64).toLowerCase();

export function maskInvite(link: string): string {
  return link.replace(/([#&]p=)[^&]*/, '$1••••••');
}
