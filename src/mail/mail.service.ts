import { Injectable, Logger } from '@nestjs/common';
import nodemailer from 'nodemailer';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

const REQUIRED = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'MAIL_FROM'] as const;

/**
 * Outgoing email over SMTP. It never pretends: send() answers true only when
 * the mail server accepted the message. Callers that hold a one-time link must
 * handle "not sent" themselves.
 *
 * Note: Render's free web services block outbound ports 25, 465 and 587, so use
 * a provider that also accepts SMTP on another port such as 2525.
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger('Mail');

  isConfigured(): boolean {
    return REQUIRED.every((name) => !!process.env[name]?.trim());
  }

  async send(mail: Mail): Promise<boolean> {
    if (!this.isConfigured()) return false;
    const port = Number(process.env.SMTP_PORT);
    try {
      const transport = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port,
        secure: port === 465,
        // on other ports, never send the password over an unencrypted connection in production
        requireTLS: port !== 465 && process.env.NODE_ENV === 'production',
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      });
      const info = await transport.sendMail({ from: process.env.MAIL_FROM, ...mail });
      return info.accepted.length > 0;
    } catch (e) {
      // only the error code: no message body, so no link can reach the logs
      this.logger.error(`Sending "${mail.subject}" failed (${(e as { code?: string }).code ?? 'unknown error'})`);
      return false;
    }
  }

  /** For development without a mail server: print the link. Does nothing in production. */
  logDevLink(what: string, to: string, link: string) {
    if (process.env.NODE_ENV === 'production') return;
    this.logger.warn(`Email is not set up, so nothing was sent. DEV ONLY ${what} link for ${to}: ${link}`);
  }
}
