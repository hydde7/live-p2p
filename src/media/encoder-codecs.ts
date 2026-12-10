/**
 * Audio: AAC first (Safari's MSE does not play Opus in MP4), Opus as fallback (Windows N may lack AAC in Chromium).
 * `hardware` = `isConfigSupported({ hardwareAcceleration: 'prefer-hardware' })` of the chosen video codec at the
 * largest requested size: no web API tells which encoder ran, and without hardware the room offers only 480p.
 */
import { MEDIA, QUALITIES, QUALITY_PROFILES, type Quality, type QualityProfile } from '../contracts';

export type HostVideoCodec = 'avc' | 'av1' | 'vp9';
export type HostAudioCodec = 'opus' | 'aac';

export interface VideoCodecChoice {
  readonly codec: HostVideoCodec;
  readonly probeString: string;
  readonly fullCodecString: string | null;
  readonly hardware: boolean | null;
}

export interface AudioCodecChoice {
  readonly codec: HostAudioCodec;
  readonly probeString: string;
}

export interface EncoderSupport {
  readonly video: VideoCodecChoice | null;
  readonly audio: AudioCodecChoice | null;
  readonly hardware: boolean | null;
}

interface VideoCandidate {
  readonly codec: HostVideoCodec;
  readonly probeString: string;
  readonly fullCodecString: string | null;
  readonly requireHardware: boolean;
}

export const VIDEO_CANDIDATES: readonly VideoCandidate[] = [
  { codec: 'avc', probeString: 'avc1.64001f', fullCodecString: 'avc1.64001f', requireHardware: false },
  { codec: 'av1', probeString: 'av01.0.08M.08', fullCodecString: null, requireHardware: true },
  { codec: 'vp9', probeString: 'vp09.00.31.08', fullCodecString: null, requireHardware: false },
];

export const AUDIO_CANDIDATES: readonly AudioCodecChoice[] = [
  { codec: 'aac', probeString: 'mp4a.40.2' },
  { codec: 'opus', probeString: 'opus' },
];

export interface CodecApi {
  readonly VideoEncoder?: { isConfigSupported(config: VideoEncoderConfig): Promise<VideoEncoderSupport> } | undefined;
  readonly AudioEncoder?: { isConfigSupported(config: AudioEncoderConfig): Promise<AudioEncoderSupport> } | undefined;
}

const defaultApi = (): CodecApi => globalThis as unknown as CodecApi;

export function largestProfile(qualities: readonly Quality[]): QualityProfile {
  let best: QualityProfile = QUALITY_PROFILES['480p'];
  for (const quality of qualities) {
    const profile = QUALITY_PROFILES[quality];
    if (profile.width * profile.height > best.width * best.height) best = profile;
  }
  return best;
}

async function supported(api: CodecApi, config: VideoEncoderConfig): Promise<boolean> {
  try {
    const result = await api.VideoEncoder?.isConfigSupported(config);
    return result?.supported === true;
  } catch {
    return false;
  }
}

export async function probeVideoCodec(profile: QualityProfile, api: CodecApi = defaultApi()): Promise<VideoCodecChoice | null> {
  if (!api.VideoEncoder) return null;
  for (const candidate of VIDEO_CANDIDATES) {
    const fullHd = profile.height > QUALITY_PROFILES['720p'].height;
    const probeString = fullHd && candidate.codec === 'avc' ? 'avc1.640028'
      : fullHd && candidate.codec === 'vp9' ? 'vp09.00.40.08' : candidate.probeString;
    const base: VideoEncoderConfig = {
      codec: probeString,
      width: profile.width,
      height: profile.height,
      bitrate: profile.videoBitrate,
      framerate: profile.maxFps,
      latencyMode: 'realtime',
      ...(candidate.codec === 'avc' ? { avc: { format: 'avc' as const } } : {}),
    };
    const [anyEncoder, hardware] = await Promise.all([
      supported(api, { ...base, hardwareAcceleration: 'no-preference' }),
      supported(api, { ...base, hardwareAcceleration: 'prefer-hardware' }),
    ]);
    if (candidate.requireHardware && !hardware) continue;
    if (anyEncoder || hardware) {
      return { codec: candidate.codec, probeString, fullCodecString: candidate.fullCodecString === null ? null : probeString, hardware };
    }
  }
  return null;
}

export async function probeAudioCodec(api: CodecApi = defaultApi()): Promise<AudioCodecChoice | null> {
  if (!api.AudioEncoder) return null;
  for (const candidate of AUDIO_CANDIDATES) {
    try {
      const result = await api.AudioEncoder.isConfigSupported({
        codec: candidate.probeString,
        sampleRate: MEDIA.audioSampleRate,
        numberOfChannels: MEDIA.audioChannels,
        bitrate: MEDIA.audioBitrate,
      });
      if (result.supported === true) return candidate;
    } catch {
      // Not supported with this config: try the next codec.
    }
  }
  return null;
}

export async function probeEncoderSupport(qualities: readonly Quality[] = QUALITIES, api: CodecApi = defaultApi()): Promise<EncoderSupport> {
  const [video, audio] = await Promise.all([probeVideoCodec(largestProfile(qualities), api), probeAudioCodec(api)]);
  return { video, audio, hardware: video ? video.hardware : null };
}
