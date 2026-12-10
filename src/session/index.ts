import {
  MEDIA, PROTOCOL_VERSION, QUALITIES, ROOM_LIMITS, asCommonMs, createRoomCode, isValidRoomCode, localNow,
  type Invite, type LobbyNetwork, type PeerCapabilities, type RoomHandle,
  type RoomOptions, type RoomSettings, type SessionModule, type SessionUiHooks,
} from '../contracts';
import { createCapture } from '../media/capture';
import { createTransport, deriveRoomJoinParams } from '../net';
import { browserTimers } from '../net/timers';
import { RoomSession } from './room';
import { abortable, diagnosticCode, RoomOpenError } from './opening';

type Opening = {
  readonly invite: Invite;
  readonly nickname: string;
  readonly networks: readonly LobbyNetwork[];
  readonly host: RoomOptions | null;
  readonly lowerQualityOnFailure: boolean;
};

function capabilities(canHost: boolean): PeerCapabilities {
  const ua = navigator.userAgent;
  const browser = /Firefox\//.test(ua) ? 'firefox' : /OPR\//.test(ua) ? 'opera' : /Edg\//.test(ua) ? 'edge'
    : /Chrome\//.test(ua) ? 'chrome' : 'other';
  return { protocol: PROTOCOL_VERSION, browser, canHost, hardwareEncoder: null };
}

async function connect(opening: Opening, ui?: SessionUiHooks, externalSignal?: AbortSignal): Promise<RoomHandle> {
  const controller = new AbortController();
  const { signal } = controller;
  const abort = (): void => controller.abort(externalSignal?.reason);
  const onPageHide = (): void => controller.abort();
  if (externalSignal?.aborted) abort();
  else externalSignal?.addEventListener('abort', abort, { once: true });
  window.addEventListener('pagehide', onPageHide, { once: true });
  let microphone: MediaStreamTrack | null = null;
  let room: RoomSession | null = null;
  try {
    signal.throwIfAborted();
    if (typeof MediaSource === 'undefined') throw new RoomOpenError('mse-unsupported');
    if (typeof RTCPeerConnection === 'undefined') throw new RoomOpenError('peer-connection-error');
    const capturePort = createCapture();
    let caps = capabilities(capturePort.support.canHost);
    let settings: RoomSettings | null = null;
    let softwareOnly = false;
    const options = opening.host;
    if (options) {
      if (!caps.canHost) throw new RoomOpenError(capturePort.support.reason ?? 'browser-cannot-host');
      let qualities = QUALITIES.slice(Math.max(0, QUALITIES.indexOf(options.maxQuality)));
      const hostMedia = await abortable(import('../media/host'), signal);
      let support = await abortable(hostMedia.probeEncoderSupport(qualities), signal);
      while (qualities.length > 1 && !support.hardware) {
        qualities = qualities.slice(1);
        support = await abortable(hostMedia.probeEncoderSupport(qualities), signal);
      }
      softwareOnly = options.maxQuality !== '480p' && qualities[0] === '480p';
      caps = { ...caps, hardwareEncoder: support.hardware };
      settings = {
        roomName: options.roomName.trim().slice(0, ROOM_LIMITS.roomNameMax) || 'Sala',
        hasPassword: Boolean(opening.invite.password), listed: options.listed, qualities,
        timelineAnchor: asCommonMs(localNow()), playoutDelayMs: MEDIA.playoutDelayMs,
      };
    }
    if (ui) microphone = await abortable(ui.requestMicrophone(signal), signal, track => track?.stop());
    signal.throwIfAborted();
    const params = await abortable(deriveRoomJoinParams(opening.invite), signal);
    const social = await abortable(import('../social'), signal);
    signal.throwIfAborted();
    const transport = createTransport({ timers: browserTimers, microphone });
    const nickname = opening.nickname.trim().slice(0, ROOM_LIMITS.nicknameMax) || 'Participante';
    room = new RoomSession(transport, social.createSocial, {
      invite: opening.invite, networks: opening.networks, nickname, settings, caps, capturePort, microphone,
      lowerQualityOnFailure: opening.lowerQualityOnFailure,
    });
    microphone = null;
    if (softwareOnly) room.diagnose('encoder-software-only');
    await room.connect(params, signal);
    return room;
  } catch (error) {
    controller.abort();
    microphone?.stop();
    const code = diagnosticCode(error, 'signaling-unreachable');
    await room?.close('failed', code);
    if (error instanceof RoomOpenError || (error instanceof DOMException && error.name === 'AbortError')) throw error;
    throw new RoomOpenError(code);
  } finally {
    externalSignal?.removeEventListener('abort', abort);
    window.removeEventListener('pagehide', onPageHide);
  }
}

export async function openRoom(options: RoomOptions, ui?: SessionUiHooks, signal?: AbortSignal): Promise<RoomHandle> {
  const code = createRoomCode(crypto.getRandomValues(new Uint8Array(7)));
  return connect({
    host: options, invite: { code, password: options.password || null }, nickname: options.nickname, networks: options.networks,
    lowerQualityOnFailure: options.lowerQualityOnFailure,
  }, ui, signal);
}

export const hostRoom = openRoom;

export function joinRoom(
  invite: Invite,
  nickname: string,
  ui?: SessionUiHooks,
  options: { readonly signal?: AbortSignal; readonly networks?: readonly LobbyNetwork[]; readonly lowerQualityOnFailure?: boolean } = {},
): Promise<RoomHandle> {
  if (!isValidRoomCode(invite.code)) return Promise.reject(new RoomOpenError('join-timeout'));
  return connect({ host: null, invite, nickname, networks: options.networks ?? [], lowerQualityOnFailure: options.lowerQualityOnFailure ?? true }, ui, options.signal);
}

export const sessionModule: SessionModule = { openRoom, hostRoom, joinRoom };
