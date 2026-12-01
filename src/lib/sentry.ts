import * as Sentry from '@sentry/node';
import { env } from '../config/env';

/** Error tracking: on only when SENTRY_DSN is set. Imported first in main.ts. */
export const sentryEnabled = !!env.SENTRY_DSN && env.NODE_ENV !== 'test';

if (sentryEnabled) {
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.DEMO_MODE ? 'demo' : env.NODE_ENV,
    release: process.env.RENDER_GIT_COMMIT,
    tracesSampleRate: 0,
    // Never send request bodies, cookies or headers: they can hold passwords, PINs and tokens
    sendDefaultPii: false,
    beforeSend(event) {
      if (event.request) {
        delete event.request.data;
        delete event.request.cookies;
        delete event.request.headers;
      }
      return event;
    },
  });
}

/** Report an unexpected (5xx) error */
export function captureError(err: unknown, context?: Record<string, unknown>): void {
  if (!sentryEnabled) return;
  Sentry.captureException(err, context ? { extra: context } : undefined);
}

export async function flushSentry(): Promise<void> {
  if (sentryEnabled) await Sentry.flush(2000);
}
