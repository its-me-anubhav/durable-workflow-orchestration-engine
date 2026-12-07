import nodemailer from 'nodemailer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resetMailerCacheForTests,
  resolveMailMode,
  sendWorkflowCompletionEmail,
} from '../../src/services/mailer.service';
import { PermanentTaskError, TransientTaskError } from '../../src/errors/task-error';

describe('MailerService (Nodemailer integration)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetMailerCacheForTests();
  });

  it('defaults to simulated mode during NODE_ENV=test unless explicitly enabled for unit tests', () => {
    expect(
      resolveMailMode({ NODE_ENV: 'test', MAIL_MODE: 'smtp', SMTP_HOST: 'smtp.gmail.com' }),
    ).toBe('simulated');
    expect(resolveMailMode({ NODE_ENV: 'production', SMTP_HOST: 'smtp.gmail.com' })).toBe('smtp');
    expect(resolveMailMode({ NODE_ENV: 'development', MAIL_MODE: 'ethereal' })).toBe('ethereal');
    expect(resolveMailMode({ NODE_ENV: 'development' })).toBe('simulated');
  });

  it('sends real HTML + text email with idempotency headers in smtp mode', async () => {
    const sendMail = vi.fn().mockResolvedValue({
      messageId: '<msg-123@example.com>',
      accepted: ['anubhav@example.com'],
    });
    const createTransportSpy = vi
      .spyOn(nodemailer, 'createTransport')
      .mockReturnValue({ sendMail } as unknown as ReturnType<typeof nodemailer.createTransport>);

    const result = await sendWorkflowCompletionEmail(
      {
        workflowRunId: 'wf-101',
        taskRunId: 'task-202',
        recipient: 'anubhav@example.com',
        documentId: 'resume <final>.pdf',
        documentType: 'pdf',
        sizeBytes: 2048,
        fileSha256: 'abc123',
        approver: 'auto-reviewer',
        checksum: 'deadbeef',
        idempotencyKey: 'wf-101:task-202',
      },
      {
        NODE_ENV: 'production',
        MAIL_MODE: 'smtp',
        SMTP_HOST: 'smtp.example.com',
        SMTP_PORT: '587',
        SMTP_USER: 'bot@example.com',
        SMTP_PASS: 'secret',
      },
    );

    expect(createTransportSpy).toHaveBeenCalledTimes(1);
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'anubhav@example.com',
        subject: '[Workflow Complete] Document "resume <final>.pdf" approved',
        headers: {
          'X-Workflow-Run-Id': 'wf-101',
          'X-Idempotency-Key': 'wf-101:task-202',
        },
      }),
    );

    const sentPayload = sendMail.mock.calls[0]?.[0] as { html?: string };
    expect(sentPayload.html).toContain('resume &lt;final&gt;.pdf');
    expect(result).toEqual({
      deliveryMode: 'smtp',
      recipient: 'anubhav@example.com',
      subject: '[Workflow Complete] Document "resume <final>.pdf" approved',
      messageId: '<msg-123@example.com>',
      accepted: ['anubhav@example.com'],
    });
  });

  it('creates and caches Ethereal test account and returns previewUrl', async () => {
    const createTestAccountSpy = vi.spyOn(nodemailer, 'createTestAccount').mockResolvedValue({
      user: 'ethereal-user@ethereal.email',
      pass: 'ethereal-pass',
      smtp: { host: 'smtp.ethereal.email', port: 587, secure: false },
      imap: { host: 'imap.ethereal.email', port: 993, secure: true },
      pop3: { host: 'pop3.ethereal.email', port: 995, secure: true },
      web: 'https://ethereal.email',
    });
    const sendMail = vi.fn().mockResolvedValue({
      messageId: '<eth-1@ethereal.email>',
      accepted: ['ethereal-user@ethereal.email'],
    });
    vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
      sendMail,
    } as unknown as ReturnType<typeof nodemailer.createTransport>);
    vi.spyOn(nodemailer, 'getTestMessageUrl').mockReturnValue('https://ethereal.email/message/1');

    const env = { NODE_ENV: 'development', MAIL_MODE: 'ethereal' };
    const first = await sendWorkflowCompletionEmail(
      {
        workflowRunId: 'wf-1',
        taskRunId: 't-1',
        recipient: 'not-an-email',
        documentId: 'invoice.pdf',
        idempotencyKey: 'wf-1:t-1',
      },
      env,
    );
    const second = await sendWorkflowCompletionEmail(
      {
        workflowRunId: 'wf-2',
        taskRunId: 't-2',
        recipient: 'demo@example.com',
        documentId: 'contract.pdf',
        idempotencyKey: 'wf-2:t-2',
      },
      env,
    );

    expect(createTestAccountSpy).toHaveBeenCalledTimes(1);
    expect(first.recipient).toBe('ethereal-user@ethereal.email');
    expect(first.previewUrl).toBe('https://ethereal.email/message/1');
    expect(second.recipient).toBe('demo@example.com');
  });

  it('classifies transient network outages as TransientTaskError and hard SMTP rejections as PermanentTaskError', async () => {
    const transientErr = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const sendMail = vi.fn().mockRejectedValueOnce(transientErr);
    vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
      sendMail,
    } as unknown as ReturnType<typeof nodemailer.createTransport>);

    const smtpEnv = {
      NODE_ENV: 'production',
      MAIL_MODE: 'smtp',
      SMTP_HOST: 'smtp.example.com',
      SMTP_PORT: '587',
    };

    await expect(
      sendWorkflowCompletionEmail(
        {
          workflowRunId: 'wf-err',
          taskRunId: 't-1',
          recipient: 'user@example.com',
          documentId: 'doc.pdf',
          idempotencyKey: 'wf-err:t-1',
        },
        smtpEnv,
      ),
    ).rejects.toThrow(TransientTaskError);

    const authErr = Object.assign(new Error('535 Authentication failed'), {
      code: 'EAUTH',
      responseCode: 535,
    });
    sendMail.mockRejectedValueOnce(authErr);

    await expect(
      sendWorkflowCompletionEmail(
        {
          workflowRunId: 'wf-err',
          taskRunId: 't-2',
          recipient: 'user@example.com',
          documentId: 'doc.pdf',
          idempotencyKey: 'wf-err:t-2',
        },
        smtpEnv,
      ),
    ).rejects.toThrow(PermanentTaskError);

    await expect(
      sendWorkflowCompletionEmail(
        {
          workflowRunId: 'wf-err',
          taskRunId: 't-3',
          recipient: 'invalid-address',
          documentId: 'doc.pdf',
          idempotencyKey: 'wf-err:t-3',
        },
        smtpEnv,
      ),
    ).rejects.toThrow(PermanentTaskError);
  });
});
