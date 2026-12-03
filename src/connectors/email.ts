import nodemailer from 'nodemailer';
import { PermanentError, type Connector } from './types.js';

/**
 * Envoi de courriel par SMTP.
 * Identifiant (type « smtp ») : { host, port, secure, user, password, from }
 * config : { to, cc?, subject, text?, html? }
 */
export const emailConnector: Connector = {
  name: 'email',
  description: 'Envoie un courriel par SMTP',
  async run(config, ctx) {
    const cred = ctx.credential;
    if (!cred || cred.type !== 'smtp') throw new PermanentError('le connecteur email exige un identifiant de type smtp');
    const d = cred.data;
    if (!config.to || !config.subject) throw new PermanentError('config.to et config.subject sont obligatoires');
    const transport = nodemailer.createTransport({
      host: String(d.host),
      port: Number(d.port ?? 587),
      secure: Boolean(d.secure),
      auth: d.user ? { user: String(d.user), pass: String(d.password ?? '') } : undefined,
    });
    const info = await transport.sendMail({
      from: String(d.from ?? d.user),
      to: config.to as string | string[],
      cc: config.cc as string | string[] | undefined,
      subject: String(config.subject),
      text: config.text === undefined ? undefined : String(config.text),
      html: config.html === undefined ? undefined : String(config.html),
      headers: { 'X-Idempotency-Key': ctx.idempotencyKey },
    });
    return { messageId: info.messageId, accepted: info.accepted };
  },
};
