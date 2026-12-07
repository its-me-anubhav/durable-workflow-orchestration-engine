import nodemailer, { Transporter } from 'nodemailer';
import { PermanentTaskError, TransientTaskError } from '../errors/task-error';
import { logger } from '../observability/logger';

export type MailMode = 'smtp' | 'ethereal' | 'simulated';

export interface WorkflowEmailDetails {
  workflowRunId: string;
  taskRunId: string;
  recipient: string;
  documentId: string;
  documentType?: string;
  sizeBytes?: number;
  fileSha256?: string;
  approver?: string;
  checksum?: string;
  idempotencyKey: string;
}

export interface WorkflowEmailResult {
  deliveryMode: MailMode;
  recipient: string;
  subject: string;
  messageId: string;
  accepted: string[];
  previewUrl?: string;
}

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNECTION',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ESOCKET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
]);

let cachedEtherealPromise: Promise<{ transporter: Transporter; user: string }> | null = null;
let cachedSmtpKey: string | null = null;
let cachedSmtpTransporter: Transporter | null = null;

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatByteCount(bytes: number | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) {
    return null;
  }
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isBasicEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

/**
 * Determines active email delivery mode from environment configuration.
 * Automated test runs stay simulated unless overridden in direct tests.
 */
export function resolveMailMode(rawEnv: NodeJS.ProcessEnv = process.env): MailMode {
  if (rawEnv.NODE_ENV === 'test' && !rawEnv.MAIL_MODE_ALLOW_IN_TEST) {
    return 'simulated';
  }

  const configured = rawEnv.MAIL_MODE?.trim().toLowerCase();
  if (configured === 'simulated' || configured === 'ethereal' || configured === 'smtp') {
    return configured;
  }

  if (rawEnv.SMTP_HOST?.trim()) {
    return 'smtp';
  }

  return 'simulated';
}

function getSmtpTransporter(rawEnv: NodeJS.ProcessEnv): { transporter: Transporter; from: string } {
  const host = rawEnv.SMTP_HOST?.trim();
  const user = rawEnv.SMTP_USER?.trim();
  const pass = rawEnv.SMTP_PASS;
  const port = Number(rawEnv.SMTP_PORT || 587);
  const secure = rawEnv.SMTP_SECURE === 'true' || port === 465;

  if (!host) {
    throw new PermanentTaskError(
      'SMTP_CONFIG_MISSING',
      'MAIL_MODE is smtp but SMTP_HOST is not configured',
    );
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new PermanentTaskError('SMTP_CONFIG_INVALID', `Invalid SMTP_PORT value: "${port}"`);
  }

  const from =
    rawEnv.SMTP_FROM?.trim() ||
    (user && isBasicEmail(user)
      ? `Workflow Engine <${user}>`
      : 'Workflow Engine <noreply@workflow.local>');

  const configKey = JSON.stringify({ host, port, secure, user: user ?? '', pass: pass ?? '' });
  if (!cachedSmtpTransporter || cachedSmtpKey !== configKey) {
    cachedSmtpTransporter = nodemailer.createTransport({
      host,
      port,
      secure,
      ...(user && pass ? { auth: { user, pass } } : {}),
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
    cachedSmtpKey = configKey;
  }

  return { transporter: cachedSmtpTransporter, from };
}

async function getEtherealTransporter(): Promise<{ transporter: Transporter; user: string }> {
  if (!cachedEtherealPromise) {
    cachedEtherealPromise = nodemailer
      .createTestAccount()
      .then((account) => ({
        user: account.user,
        transporter: nodemailer.createTransport({
          host: account.smtp.host,
          port: account.smtp.port,
          secure: account.smtp.secure,
          auth: {
            user: account.user,
            pass: account.pass,
          },
          connectionTimeout: 10_000,
          greetingTimeout: 10_000,
          socketTimeout: 15_000,
        }),
      }))
      .catch((err) => {
        cachedEtherealPromise = null;
        throw err;
      });
  }

  return cachedEtherealPromise;
}

function classifyMailError(err: unknown): TransientTaskError | PermanentTaskError {
  const errObj = err as { code?: string; responseCode?: number; message?: string };
  const code = errObj?.code ?? '';
  const responseCode = errObj?.responseCode;
  const message = errObj?.message || 'Unknown email delivery failure';

  if (
    TRANSIENT_NETWORK_CODES.has(code) ||
    (typeof responseCode === 'number' && responseCode >= 400 && responseCode < 500)
  ) {
    return new TransientTaskError('EMAIL_DELIVERY_TRANSIENT_ERROR', message);
  }

  if (code === 'EAUTH' || (typeof responseCode === 'number' && responseCode >= 500)) {
    return new PermanentTaskError('EMAIL_DELIVERY_FAILED', message);
  }

  return new TransientTaskError('EMAIL_DELIVERY_TRANSIENT_ERROR', message);
}

function buildEmailBodies(details: WorkflowEmailDetails): {
  subject: string;
  text: string;
  html: string;
} {
  const subject = `[Workflow Complete] Document "${details.documentId}" approved`;
  const formattedSize = formatByteCount(details.sizeBytes);

  const textLines = [
    `Your document workflow run has completed successfully.`,
    ``,
    `Document: ${details.documentId}`,
    ...(details.documentType ? [`Type: ${details.documentType.toUpperCase()}`] : []),
    ...(formattedSize ? [`Size: ${formattedSize}`] : []),
    ...(details.fileSha256 ? [`SHA-256: ${details.fileSha256}`] : []),
    ...(details.checksum ? [`Processing Checksum: ${details.checksum}`] : []),
    ...(details.approver ? [`Approved By: ${details.approver}`] : []),
    `Workflow Run ID: ${details.workflowRunId}`,
    `Idempotency Key: ${details.idempotencyKey}`,
  ];

  const rows: Array<[string, string]> = [
    ['Document', details.documentId],
    ...(details.documentType
      ? [['Type', details.documentType.toUpperCase()] as [string, string]]
      : []),
    ...(formattedSize ? [['Size', formattedSize] as [string, string]] : []),
    ...(details.fileSha256 ? [['SHA-256', details.fileSha256] as [string, string]] : []),
    ...(details.checksum ? [['Checksum', details.checksum] as [string, string]] : []),
    ...(details.approver ? [['Approved By', details.approver] as [string, string]] : []),
    ['Workflow Run ID', details.workflowRunId],
    ['Idempotency Key', details.idempotencyKey],
  ];

  const htmlRows = rows
    .map(
      ([label, value]) =>
        `<tr><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;color:#475569;font-weight:600;white-space:nowrap;">${escapeHtml(label)}</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;color:#0f172a;font-family:ui-monospace,monospace;font-size:13px;word-break:break-all;">${escapeHtml(value)}</td></tr>`,
    )
    .join('');

  const html = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
      <div style="background:#0f172a;color:#f8fafc;padding:20px 24px;">
        <div style="font-size:12px;letter-spacing:0.06em;text-transform:uppercase;color:#38bdf8;font-weight:700;">Durable Workflow Orchestration Engine</div>
        <h2 style="margin:6px 0 0;font-size:18px;">Document Workflow Completed</h2>
      </div>
      <div style="padding:20px 24px;">
        <p style="margin:0 0 16px;color:#334155;font-size:14px;line-height:1.5;">
          All pipeline stages (<strong>validate → process → approval → notify</strong>) succeeded for your submission.
        </p>
        <table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;border-radius:8px;">
          ${htmlRows}
        </table>
      </div>
    </div>
  `.trim();

  return { subject, text: textLines.join('\n'), html };
}

/**
 * Resets cached Nodemailer transporters cleanly for unit testing.
 */
export function resetMailerCacheForTests(): void {
  cachedEtherealPromise = null;
  cachedSmtpKey = null;
  cachedSmtpTransporter = null;
}

/**
 * Sends a durable completion notification email via configured SMTP, Ethereal test inbox,
 * or deterministic simulation mode.
 */
export async function sendWorkflowCompletionEmail(
  details: WorkflowEmailDetails,
  rawEnv: NodeJS.ProcessEnv = process.env,
): Promise<WorkflowEmailResult> {
  const mode = resolveMailMode(rawEnv);
  const { subject, text, html } = buildEmailBodies(details);

  if (mode === 'simulated') {
    return {
      deliveryMode: 'simulated',
      recipient: details.recipient,
      subject,
      messageId: `sim-${details.idempotencyKey}`,
      accepted: [details.recipient],
    };
  }

  try {
    let transporter: Transporter;
    let from: string;
    let targetRecipient = details.recipient;

    if (mode === 'ethereal') {
      const ethereal = await getEtherealTransporter();
      transporter = ethereal.transporter;
      from = `Workflow Engine <${ethereal.user}>`;
      if (!isBasicEmail(targetRecipient)) {
        targetRecipient = ethereal.user;
      }
    } else {
      const smtp = getSmtpTransporter(rawEnv);
      transporter = smtp.transporter;
      from = smtp.from;
      if (!isBasicEmail(targetRecipient)) {
        throw new PermanentTaskError(
          'INVALID_NOTIFICATION_RECIPIENT',
          `Cannot send SMTP email: submittedBy "${details.recipient}" is not a valid email address`,
        );
      }
    }

    const info = await transporter.sendMail({
      from,
      to: targetRecipient,
      subject,
      text,
      html,
      headers: {
        'X-Workflow-Run-Id': details.workflowRunId,
        'X-Idempotency-Key': details.idempotencyKey,
      },
    });

    const previewUrlRaw = mode === 'ethereal' ? nodemailer.getTestMessageUrl(info) : false;
    const previewUrl = typeof previewUrlRaw === 'string' ? previewUrlRaw : undefined;

    logger.info('Workflow completion email sent', {
      workflowRunId: details.workflowRunId,
      taskRunId: details.taskRunId,
      deliveryMode: mode,
      recipient: targetRecipient,
      messageId: info.messageId,
      ...(previewUrl ? { previewUrl } : {}),
    });

    return {
      deliveryMode: mode,
      recipient: targetRecipient,
      subject,
      messageId: info.messageId,
      accepted: (info.accepted ?? [targetRecipient]).map(String),
      ...(previewUrl ? { previewUrl } : {}),
    };
  } catch (err) {
    if (err instanceof PermanentTaskError || err instanceof TransientTaskError) {
      throw err;
    }
    throw classifyMailError(err);
  }
}
