import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../config/env';

let transporter: Transporter | null = null;

function getTransporter(): Transporter | null {
  if (!env.SMTP_EMAIL || !env.SMTP_PASSWORD) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: env.SMTP_EMAIL,
        pass: env.SMTP_PASSWORD,
      },
    });
  }
  return transporter;
}

export async function sendTransactionalEmail(params: {
  to: string;
  subject: string;
  text: string;
}): Promise<{ sent: boolean; reason?: string }> {
  const tx = getTransporter();
  if (!tx) {
    return { sent: false, reason: 'SMTP_UNCONFIGURED' };
  }
  await tx.sendMail({
    from: `"BIKE SOS" <${env.SMTP_EMAIL}>`,
    to: params.to,
    subject: params.subject,
    text: params.text,
  });
  return { sent: true };
}
