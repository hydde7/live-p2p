import { VPN_RTT } from '../contracts';

export type PingTone = 'ok' | 'warn' | 'bad' | 'off';

export interface PingBand {
  readonly bars: 0 | 1 | 2 | 3 | 4 | 5;
  readonly tone: PingTone;
  readonly word: 'bom' | 'razoável' | 'ruim' | 'sem resposta';
}

export function pingBand(rttMs: number | null): PingBand {
  if (rttMs === null || !Number.isFinite(rttMs) || rttMs < 0) return { bars: 0, tone: 'off', word: 'sem resposta' };
  if (rttMs <= 40) return { bars: 5, tone: 'ok', word: 'bom' };
  if (rttMs <= 80) return { bars: 4, tone: 'ok', word: 'bom' };
  if (rttMs <= 150) return { bars: 3, tone: 'warn', word: 'razoável' };
  if (rttMs <= 300) return { bars: 2, tone: 'bad', word: 'ruim' };
  return { bars: 1, tone: 'bad', word: 'ruim' };
}

/** RTT above the 3-bar band: the room panel points to the Relay/TCP help (`vpn-rtt-high`). */
export const isHighVpnRtt = (rttMs: number | null): boolean => rttMs !== null && rttMs > VPN_RTT.highMs;

export function pingLabel(rttMs: number | null): string {
  const band = pingBand(rttMs);
  if (rttMs === null) return 'Ping ainda não medido';
  if (band.bars === 0) return 'Sem resposta';
  return `Ping ${Math.round(rttMs)} ms, ${band.word}`;
}
