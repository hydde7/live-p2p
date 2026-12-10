import { DIAGNOSTICS, type DiagnosticCode } from '../contracts';

export class RoomOpenError extends Error {
  constructor(readonly code: DiagnosticCode) { super(code); }
}

export function diagnosticCode(error: unknown, fallback: DiagnosticCode): DiagnosticCode {
  if (typeof error !== 'object' || error === null || !('code' in error)) return fallback;
  const { code } = error;
  return typeof code === 'string' && Object.hasOwn(DIAGNOSTICS, code) ? code as DiagnosticCode : fallback;
}

/** Reject promptly on exit and dispose anything the browser returns from a late permission prompt. */
export function abortable<T>(operation: Promise<T>, signal: AbortSignal, discard?: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void operation.then(value => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) discard?.(value);
      else resolve(value);
    }, error => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}
