/**
 * Zero-dependency SMTP Mailer (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`)
 * Supports SMTPS (465 implicit TLS), STARTTLS (587), and Plain (25), plus `MemoryMailSender` for tests.
 */

import net from 'node:net';
import tls from 'node:tls';
import type { AppEnv } from '../env.js';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface MailSendResult {
  accepted: boolean;
  provider: 'smtp' | 'memory';
  messageId?: string;
}

export interface MailSender {
  readonly enabled: boolean;
  send(msg: MailMessage): Promise<MailSendResult>;
}

export class MailDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MailDeliveryError';
  }
}

export class MemoryMailSender implements MailSender {
  readonly enabled = true;
  readonly sent: MailMessage[] = [];

  async send(msg: MailMessage): Promise<MailSendResult> {
    this.sent.push(msg);
    return {
      accepted: true,
      provider: 'memory',
      messageId: `mem-${this.sent.length}@cardien.local`,
    };
  }
}

export class DisabledMailSender implements MailSender {
  readonly enabled = false;

  async send(_msg: MailMessage): Promise<MailSendResult> {
    throw new MailDeliveryError('邮件服务未配置（请设置 SMTP_HOST 与 SMTP_FROM）');
  }
}

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
  fromName?: string;
  timeoutMs?: number;
}

const DEFAULT_SMTP_TIMEOUT_MS = 10_000;

function isLoopbackHost(host: string): boolean {
  const norm = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return norm === '127.0.0.1' || norm === '::1' || norm === 'localhost';
}

function sanitizeHeaderVal(s: string): string {
  return String(s || '').replace(/[\r\n]+/g, ' ').trim();
}

function readSmtpResponse(
  sock: net.Socket | tls.TLSSocket,
  timeoutMs: number = DEFAULT_SMTP_TIMEOUT_MS,
): Promise<{ code: number; text: string }> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new MailDeliveryError('SMTP 响应超时'));
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      // Last element after trailing \r\n is ''
      if (lines.length < 2 || lines[lines.length - 1] !== '') return;
      const nonEmpty = lines.filter(Boolean);
      const last = nonEmpty[nonEmpty.length - 1] || '';
      if (/^\d{3} /.test(last)) {
        cleanup();
        resolve({ code: Number(last.slice(0, 3)), text: nonEmpty.join('\n') });
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new MailDeliveryError('SMTP 连接意外关闭'));
    };
    function cleanup() {
      clearTimeout(timer);
      sock.off('data', onData);
      sock.off('error', onError);
      sock.off('close', onClose);
    }
    sock.on('data', onData);
    sock.once('error', onError);
    sock.once('close', onClose);
  });
}

async function smtpCommand(
  sock: net.Socket | tls.TLSSocket,
  cmd: string,
  expectedCodes: number[],
  timeoutMs: number = DEFAULT_SMTP_TIMEOUT_MS,
): Promise<string> {
  const waiter = readSmtpResponse(sock, timeoutMs);
  sock.write(`${cmd}\r\n`);
  const res = await waiter;
  if (!expectedCodes.includes(res.code)) {
    throw new MailDeliveryError(`SMTP 命令失败 (${res.code}): ${res.text}`);
  }
  return res.text;
}

export class SmtpMailSender implements MailSender {
  readonly enabled = true;
  private readonly cfg: SmtpConfig;

  constructor(cfg: SmtpConfig) {
    this.cfg = cfg;
  }

  async send(msg: MailMessage): Promise<MailSendResult> {
    const to = sanitizeHeaderVal(msg.to);
    const from = sanitizeHeaderVal(this.cfg.from);
    const fromName = sanitizeHeaderVal(this.cfg.fromName || 'Cardien');
    const subject = sanitizeHeaderVal(msg.subject);
    if (!to || !from) throw new MailDeliveryError('收件人或发件人邮箱不能为空');

    const timeoutMs = this.cfg.timeoutMs ?? DEFAULT_SMTP_TIMEOUT_MS;
    let sock: net.Socket | tls.TLSSocket = await new Promise((resolve, reject) => {
      let settled = false;
      const s = this.cfg.secure
        ? tls.connect({
            host: this.cfg.host,
            port: this.cfg.port,
            ...(net.isIP(this.cfg.host) ? {} : { servername: this.cfg.host }),
          })
        : net.createConnection({ host: this.cfg.host, port: this.cfg.port });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        s.destroy();
        reject(new MailDeliveryError('SMTP 连接超时'));
      }, timeoutMs);
      const onErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        s.destroy();
        reject(err);
      };
      const onReady = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        s.off('error', onErr);
        resolve(s);
      };
      s.once('error', onErr);
      s.once(this.cfg.secure ? 'secureConnect' : 'connect', onReady);
    });

    try {
      const greeting = await readSmtpResponse(sock, timeoutMs);
      if (greeting.code !== 220) throw new MailDeliveryError(`SMTP 握手失败: ${greeting.text}`);

      const ehloDomain = from.split('@')[1] || 'localhost';
      const ehloResp = await smtpCommand(sock, `EHLO ${ehloDomain}`, [250], timeoutMs);

      let isEncrypted = Boolean(this.cfg.secure);
      if (!this.cfg.secure && /STARTTLS/i.test(ehloResp)) {
        await smtpCommand(sock, 'STARTTLS', [220], timeoutMs);
        const plainSock = sock;
        sock = await new Promise<tls.TLSSocket>((resolve, reject) => {
          let settled = false;
          const tlsSock = tls.connect({
            socket: plainSock,
            ...(net.isIP(this.cfg.host) ? {} : { servername: this.cfg.host }),
          });
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            tlsSock.destroy();
            plainSock.destroy();
            reject(new MailDeliveryError('SMTP STARTTLS 握手超时'));
          }, timeoutMs);
          const onErr = (err: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            tlsSock.destroy();
            plainSock.destroy();
            reject(err);
          };
          const onSecure = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            tlsSock.off('error', onErr);
            resolve(tlsSock);
          };
          tlsSock.once('error', onErr);
          tlsSock.once('secureConnect', onSecure);
        });
        isEncrypted = true;
        await smtpCommand(sock, `EHLO ${ehloDomain}`, [250], timeoutMs);
      }

      if (this.cfg.user && this.cfg.pass) {
        if (!isEncrypted && !isLoopbackHost(this.cfg.host)) {
          throw new MailDeliveryError('拒绝在未加密的非回环 SMTP 连接上发送明文认证凭据（请启用 SMTPS 或 STARTTLS）');
        }
        const plainToken = Buffer.from(`\0${this.cfg.user}\0${this.cfg.pass}`, 'utf8').toString('base64');
        await smtpCommand(sock, `AUTH PLAIN ${plainToken}`, [235], timeoutMs);
      }

      await smtpCommand(sock, `MAIL FROM:<${from}>`, [250], timeoutMs);
      await smtpCommand(sock, `RCPT TO:<${to}>`, [250, 251], timeoutMs);
      await smtpCommand(sock, 'DATA', [354], timeoutMs);

      const boundary = `cardien_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
      const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
      const encodedFromName = `=?UTF-8?B?${Buffer.from(fromName, 'utf8').toString('base64')}?=`;

      const headers = [
        `From: ${encodedFromName} <${from}>`,
        `To: <${to}>`,
        `Subject: ${encodedSubject}`,
        `Date: ${new Date().toUTCString()}`,
        'MIME-Version: 1.0',
        msg.html
          ? `Content-Type: multipart/alternative; boundary="${boundary}"`
          : 'Content-Type: text/plain; charset=UTF-8',
      ];

      let body = '';
      if (msg.html) {
        body = [
          `--${boundary}`,
          'Content-Type: text/plain; charset=UTF-8',
          'Content-Transfer-Encoding: base64',
          '',
          Buffer.from(msg.text, 'utf8').toString('base64'),
          `--${boundary}`,
          'Content-Type: text/html; charset=UTF-8',
          'Content-Transfer-Encoding: base64',
          '',
          Buffer.from(msg.html, 'utf8').toString('base64'),
          `--${boundary}--`,
        ].join('\r\n');
      } else {
        body = msg.text;
      }

      const rawData = `${headers.join('\r\n')}\r\n\r\n${body}`
        .split(/\r?\n/)
        .map((line) => (line.startsWith('.') ? `.${line}` : line))
        .join('\r\n');

      const dataResp = await smtpCommand(sock, `${rawData}\r\n.`, [250], timeoutMs);
      await smtpCommand(sock, 'QUIT', [221, 250], timeoutMs).catch(() => '');
      return {
        accepted: true,
        provider: 'smtp',
        messageId: dataResp.slice(4).trim(),
      };
    } finally {
      sock.destroy();
    }
  }
}

export function createMailSender(env: AppEnv): MailSender {
  if (env.SMTP_HOST && env.SMTP_FROM) {
    return new SmtpMailSender({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      user: env.SMTP_USER || undefined,
      pass: env.SMTP_PASS || undefined,
      from: env.SMTP_FROM,
      fromName: env.SMTP_FROM_NAME || 'Cardien',
    });
  }
  if (env.NODE_ENV !== 'production') {
    return new MemoryMailSender();
  }
  return new DisabledMailSender();
}
