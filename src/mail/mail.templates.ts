import type { Mail } from './mail.service.js';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ENTITIES[c]);

function layout(to: string, subject: string, lines: string[], button: string, link: string, note: string): Mail {
  return {
    to,
    subject,
    text: `${lines.join('\n\n')}\n\n${button}: ${link}\n\n${note}`,
    html: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;max-width:480px">
${lines.map((l) => `<p>${escape(l)}</p>`).join('\n')}
<p><a href="${escape(link)}"><b>${escape(button)}</b></a></p>
<p>${escape(note)}</p>
<p style="word-break:break-all">${escape(link)}</p>
</div>`,
  };
}

export const resetMail = (to: string, name: string, link: string) =>
  layout(
    to,
    'Reset your LayerOne password',
    [`Hi ${name},`, 'Someone asked to reset the password for this LayerOne account.'],
    'Choose a new password',
    link,
    'The link works once and expires in 1 hour. If this was not you, ignore this email: your password stays the same.',
  );

export const inviteMail = (to: string, name: string, farm: string, by: string, link: string) =>
  layout(
    to,
    `You are invited to ${farm} on LayerOne`,
    [`Hi ${name},`, `${by} invited you to join ${farm} on LayerOne.`],
    'Accept the invitation',
    link,
    'The link works once and expires in 7 days.',
  );

export const verifyMail = (to: string, name: string, link: string) =>
  layout(
    to,
    'Confirm your email for LayerOne',
    [`Hi ${name},`, 'Please confirm that this email address is yours.'],
    'Confirm my email',
    link,
    'The link works once and expires in 24 hours. If you did not create a LayerOne account, ignore this email.',
  );
