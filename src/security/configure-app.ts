import type { INestApplication } from '@nestjs/common';
import { json, type RequestHandler } from 'express';

/** Meta says a WhatsApp webhook payload can be up to 3 MB. Every other route keeps the small default (100 kB). */
const WEBHOOK_BODY_LIMIT = '3mb';

/**
 * The larger JSON parser, for the webhook alone. It runs before Nest's own
 * parsers (configureApp is called before app.init / app.listen), which then
 * leave the already-read body alone. It keeps the raw bytes, which the
 * signature check needs. The function must not be called "jsonParser": Nest
 * would take that for its own global parser and not add one.
 */
function webhookBody(): RequestHandler {
  const parse = json({
    limit: WEBHOOK_BODY_LIMIT,
    verify: (req, _res, buffer) => {
      (req as { rawBody?: Buffer }).rawBody = buffer;
    },
  });
  return function whatsappWebhookBody(req, res, next) {
    parse(req, res, next);
  };
}

/** HTTP settings shared by src/main.ts and the test harness. */
export function configureApp(app: INestApplication) {
  const express = app.getHttpAdapter().getInstance() as {
    set(name: string, value: unknown): void;
    disable(name: string): void;
  };
  // How many proxies in front of the API may be believed for req.ip. Never
  // "true": that would believe whatever a caller writes in X-Forwarded-For.
  const hops = Number(process.env.TRUST_PROXY_HOPS ?? (process.env.NODE_ENV === 'production' ? 1 : 0));
  express.set('trust proxy', Number.isInteger(hops) && hops > 0 ? hops : false);
  express.disable('x-powered-by');
  // Answers belong to one signed-in person: no cache (the website's CDN
  // included) may keep them. A route may still set its own header.
  app.use((_req: unknown, res: { setHeader(n: string, v: string): void }, next: () => void) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  // the path includes the "api" global prefix set by every caller
  app.use('/api/whatsapp/webhook', webhookBody());
}
