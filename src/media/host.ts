// No top-level side effects: importing it early (hover/focus prefetch) costs nothing but the download.
import type { HostMediaModule } from '../contracts';
import { createCapture } from './capture';
import { createEncoder } from './encoder';

export { createCapture, createEncoder };
export { CAPTURE_TRACK_CONSTRAINTS, displayMediaOptions, mapCaptureError, type CaptureFailure, type TabCapture, type TabCapturePort } from './capture';
export { EncoderStartError, nextFragmentBoundary, probeEncoderSupport, wireMessage, wireMessages, type EncoderStatsDetail, type EncoderSupport, type HostEncoder } from './encoder';

export const hostMediaModule: HostMediaModule = { createCapture, createEncoder };
