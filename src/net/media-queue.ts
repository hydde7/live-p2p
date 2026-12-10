import { BACKPRESSURE, CHANNELS, MEDIA_FLAG_REPAIR, MEDIA_MESSAGE_BYTES, readMediaHeader } from '../contracts';
import type { DurationMs, ImmutableBytes, LocalMs, MediaQueueState, MediaSendResult, Quality, TimerPort } from '../contracts';

export const MEDIA_QUEUE_DEADLINE_MS: DurationMs = CHANNELS.media.maxPacketLifeTime;
const SWEEP_MS: DurationMs = 250;
const RATE_WINDOW_MS: DurationMs = 500;
const RATE_SMOOTHING = 0.3;
const MAX_GROUP_RECORDS = 16;

export interface MediaChannelLike {
  readonly readyState: RTCDataChannelState;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  send(data: Uint8Array<ArrayBuffer>): void;
}

export type MediaDropReason = 'queue-full' | 'deadline' | 'send-error';

export interface MediaQueueOptions {
  readonly timers: TimerPort;
  readonly channel: () => MediaChannelLike | null;
  readonly canSend: () => boolean;
  readonly maxMessageBytes: () => number;
  readonly deadlineMs?: DurationMs;
  readonly onDrop?: (reason: MediaDropReason, fragments: number) => void;
}

export interface MediaQueueStats {
  readonly bytesSent: number;
  readonly messagesSent: number;
  readonly sendRate: number;
  readonly droppedFragments: number;
  readonly droppedMessages: number;
  readonly maxBufferedAmount: number;
}

export interface MediaQueue {
  enqueue(message: ImmutableBytes, deadline?: LocalMs): MediaSendResult;
  pump(): void;
  readonly pending: number;
  state(): MediaQueueState;
  stats(): MediaQueueStats;
  clear(): void;
}

interface FragmentGroup {
  readonly key: string;
  readonly quality: Quality;
  readonly createdAt: number;
  readonly fragmentBytes: number;
  readonly pending: { readonly index: number; readonly bytes: Uint8Array<ArrayBuffer> }[];
  expiresAt: number;
  started: boolean;
  /** Dropped fragments keep their record until the deadline, so late chunks of them are refused too. */
  dropped: boolean;
}

export function createMediaQueue(options: MediaQueueOptions): MediaQueue {
  const { timers } = options;
  const deadlineMs = options.deadlineMs ?? MEDIA_QUEUE_DEADLINE_MS;
  const groups: FragmentGroup[] = [];
  let pendingMessages = 0;
  let bytesSent = 0;
  let messagesSent = 0;
  let droppedFragments = 0;
  let droppedMessages = 0;
  let maxBufferedAmount = 0;
  let rate: number | null = null;
  let windowStart = timers.now() as number;
  let windowBytes = 0;
  let sweepTimer: number | null = null;
  let pumping = false;

  const sampleRate = (now: number): void => {
    const elapsed = now - windowStart;
    if (elapsed < RATE_WINDOW_MS) return;
    const instant = (windowBytes * 1000) / elapsed;
    rate = rate === null ? instant : rate + RATE_SMOOTHING * (instant - rate);
    windowStart = now;
    windowBytes = 0;
  };

  const highWater = (): number => {
    const sustained = rate ?? 0;
    return Math.min(BACKPRESSURE.maxHighWater, Math.max(BACKPRESSURE.minHighWater, Math.round(BACKPRESSURE.highWaterSeconds * sustained)));
  };

  const dropGroup = (group: FragmentGroup, reason: MediaDropReason): void => {
    if (group.dropped) return;
    pendingMessages -= group.pending.length;
    droppedMessages += group.pending.length;
    group.pending.length = 0;
    group.dropped = true;
    droppedFragments += 1;
    options.onDrop?.(reason, 1);
  };

  const prune = (now: number): void => {
    for (let i = groups.length - 1; i >= 0; i--) {
      const group = groups[i];
      if (!group) continue;
      if (now >= group.expiresAt && group.pending.length) dropGroup(group, 'deadline');
      if (now >= group.createdAt + deadlineMs) groups.splice(i, 1);
    }
    while (groups.length > MAX_GROUP_RECORDS) {
      const index = groups.findIndex((group) => group.pending.length === 0);
      if (index < 0) break;
      groups.splice(index, 1);
    }
  };

  const scheduleSweep = (): void => {
    if (pendingMessages === 0 || sweepTimer !== null) return;
    sweepTimer = timers.setTimeout(() => {
      sweepTimer = null;
      pump();
    }, SWEEP_MS);
  };

  const nextMessage = (): { group: FragmentGroup; message: Uint8Array<ArrayBuffer> } | null => {
    for (const group of groups) {
      const message = group.pending[0];
      if (message) return { group, message: message.bytes };
    }
    return null;
  };

  function pump(): void {
    if (pumping) return;
    pumping = true;
    try {
      const now = timers.now() as number;
      prune(now);
      sampleRate(now);
      const channel = options.channel();
      if (!channel || channel.readyState !== 'open') return;
      const limit = options.maxMessageBytes();
      while (pendingMessages > 0 && options.canSend()) {
        const water = highWater();
        if (channel.bufferedAmount >= water) {
          channel.bufferedAmountLowThreshold = Math.floor(water / BACKPRESSURE.lowWaterDivisor);
          break;
        }
        const next = nextMessage();
        if (!next) break;
        const { group, message } = next;
        if (message.byteLength > limit) {
          dropGroup(group, 'send-error');
          continue;
        }
        try {
          channel.send(message);
        } catch (error) {
          // Chromium throws OperationError when its own send queue is full: keep the chunk and retry.
          if (error instanceof DOMException && error.name === 'OperationError') break;
          dropGroup(group, 'send-error');
          continue;
        }
        group.pending.shift();
        group.started = true;
        pendingMessages -= 1;
        bytesSent += message.byteLength;
        messagesSent += 1;
        windowBytes += message.byteLength;
        if (channel.bufferedAmount > maxBufferedAmount) maxBufferedAmount = channel.bufferedAmount;
      }
      channel.bufferedAmountLowThreshold = Math.floor(highWater() / BACKPRESSURE.lowWaterDivisor);
    } finally {
      pumping = false;
      scheduleSweep();
    }
  }

  return {
    enqueue(message, deadline) {
      const view = new DataView(message.buffer, message.byteOffset, message.byteLength);
      const parsed = readMediaHeader(view);
      if (!parsed.ok || message.byteLength > MEDIA_MESSAGE_BYTES) return 'blocked';
      const { header } = parsed;
      const key = `${header.epoch}:${header.streamId}:${header.quality}:${header.seq}:${header.flags & MEDIA_FLAG_REPAIR}`;
      const now = timers.now() as number;
      if (deadline !== undefined && !Number.isFinite(deadline)) return 'blocked';
      prune(now);
      let result: MediaSendResult = 'queued';
      let group = groups.find((candidate) => candidate.key === key);
      if (group?.dropped) {
        droppedMessages += 1;
        return 'dropped';
      }
      if (group && group.fragmentBytes !== header.fragmentBytes) return 'blocked';
      if (!group) {
        group = {
          key, quality: header.quality, createdAt: now, fragmentBytes: header.fragmentBytes,
          pending: [], expiresAt: now + deadlineMs, started: false, dropped: false,
        };
        groups.push(group);
      }
      if (deadline !== undefined) group.expiresAt = Math.min(group.expiresAt, deadline);
      if (now >= group.expiresAt) {
        dropGroup(group, 'deadline');
        return 'dropped';
      }
      if (group.pending.some((chunk) => chunk.index === header.chunkIndex)) return 'dropped';
      // A group that sent its first chunks may rejoin the pending queue after a newer group.
      if (!group.pending.length) {
        const active = groups.filter((candidate) => candidate.quality === header.quality && candidate.pending.length > 0);
        const victim = active.find((candidate) => !candidate.started) ?? active[0];
        if (victim && active.length >= BACKPRESSURE.maxQueuedFragments) {
          dropGroup(victim, 'queue-full');
          result = 'dropped';
        }
      }
      const chunk = { index: header.chunkIndex, bytes: message as Uint8Array<ArrayBuffer> };
      group.pending.push(chunk);
      pendingMessages += 1;
      const before = messagesSent;
      pump();
      if (group.dropped) return 'dropped';
      if (result === 'queued' && messagesSent > before && !group.pending.includes(chunk)) result = 'sent';
      return result;
    },
    pump,
    get pending() {
      return pendingMessages;
    },
    state() {
      return {
        bufferedAmount: options.channel()?.bufferedAmount ?? 0,
        highWater: highWater(),
        queuedMessages: pendingMessages,
        droppedFragments,
      };
    },
    stats() {
      sampleRate(timers.now() as number);
      return { bytesSent, messagesSent, sendRate: rate ?? 0, droppedFragments, droppedMessages, maxBufferedAmount };
    },
    clear() {
      for (const group of groups) {
        pendingMessages -= group.pending.length;
        group.pending.length = 0;
      }
      groups.length = 0;
      pendingMessages = 0;
      if (sweepTimer !== null) timers.clearTimeout(sweepTimer);
      sweepTimer = null;
    },
  };
}
