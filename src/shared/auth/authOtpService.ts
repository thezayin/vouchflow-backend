import crypto from 'node:crypto';
import { AuthOtpPurpose } from '@prisma/client';
import { prisma } from '../../infrastructure/database/prismaClient.js';
import { IMessagingProvider } from '../../infrastructure/messaging/MessageDispatchers.js';
import { AppError } from '../errors/AppError.js';

const OTP_TTL_MS = 10 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

export class AuthOtpService {
  constructor(private readonly emailProvider: IMessagingProvider) {}

  private hashCode(email: string, purpose: AuthOtpPurpose, code: string): string {
    return crypto
      .createHash('sha256')
      .update(`${email.toLowerCase()}:${purpose}:${code}`)
      .digest('hex');
  }

  private escapeHtml(val: string): string {
    return val
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  private renderOtpHtml(params: {
    heading: string;
    lead: string;
    code: string;
    securityNote: string;
  }): string {
    const logoUrl = (process.env.APP_LOGO_URL || "").trim();
    const discordUrl = (process.env.SOCIAL_DISCORD_URL || "").trim();
    const githubUrl = (process.env.SOCIAL_GITHUB_URL || "").trim();
    const twitterUrl = (process.env.SOCIAL_TWITTER_URL || "").trim();
    const contactEmail = (process.env.CONTACT_EMAIL || "").trim();

    const brandHtml = logoUrl
      ? `<img src="${this.escapeHtml(logoUrl)}" alt="VouchFlow" height="32" style="display:inline-block;height:32px;width:auto;vertical-align:middle;margin-right:10px;border:0;" /><span style="font-size:22px;font-weight:700;color:#18181b;vertical-align:middle;letter-spacing:-0.02em;">VouchFlow</span>`
      : `<span style="display:inline-block;width:24px;height:28px;border-radius:6px;background:linear-gradient(135deg,#6366f1,#a855f7);vertical-align:middle;margin-right:10px;"></span><span style="font-size:22px;font-weight:700;color:#18181b;vertical-align:middle;letter-spacing:-0.02em;">VouchFlow</span>`;

    const links: string[] = [];
    if (discordUrl) links.push(`<a href="${this.escapeHtml(discordUrl)}" target="_blank" rel="noopener noreferrer" style="margin:0 10px;color:#52525b;text-decoration:none;font-size:12px;"><svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="display:inline-block;vertical-align:-2px;margin-right:4px;"><path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994.021-.041.001-.09-.041-.106a13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.028zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z"/></svg>Discord</a>`);
    if (githubUrl) links.push(`<a href="${this.escapeHtml(githubUrl)}" target="_blank" rel="noopener noreferrer" style="margin:0 10px;color:#52525b;text-decoration:none;font-size:12px;"><svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="display:inline-block;vertical-align:-2px;margin-right:4px;"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>GitHub</a>`);
    if (twitterUrl) links.push(`<a href="${this.escapeHtml(twitterUrl)}" target="_blank" rel="noopener noreferrer" style="margin:0 10px;color:#52525b;text-decoration:none;font-size:12px;"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="display:inline-block;vertical-align:-2px;margin-right:4px;"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>X</a>`);
    if (contactEmail) links.push(`<a href="mailto:${this.escapeHtml(contactEmail)}" style="margin:0 10px;color:#52525b;text-decoration:none;font-size:12px;"><svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="display:inline-block;vertical-align:-2px;margin-right:4px;"><path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4-8 5-8-5V6l8 5 8-5v2z"/></svg>Contact</a>`);

    const linksRow = links.length > 0 ? `<div style="margin-top:16px;">${links.join("")}</div>` : "";

    return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  </head>
  <body style="margin:0;padding:36px 16px;background-color:#f4f4f6;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#18181b;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background-color:#ffffff;border:1px solid #ececef;border-radius:16px;">
      <tr>
        <td style="padding:44px 40px 36px;text-align:center;">
          <div style="margin-bottom:28px;line-height:32px;">${brandHtml}</div>
          <h1 style="margin:0 0 14px;font-size:22px;font-weight:700;line-height:1.3;color:#18181b;">${this.escapeHtml(params.heading)}</h1>
          <p style="margin:0 auto 28px;max-width:420px;font-size:14px;line-height:1.6;color:#52525b;">${this.escapeHtml(params.lead)}</p>
          <div style="margin:0 auto 28px;max-width:360px;padding:24px 16px;background-color:#eff0f2;border-radius:10px;text-align:center;">
            <span style="font-size:28px;font-weight:600;letter-spacing:0.12em;color:#18181b;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">${this.escapeHtml(params.code)}</span>
          </div>
          <p style="margin:0 auto 32px;max-width:420px;font-size:13px;line-height:1.6;color:#71717a;">${this.escapeHtml(params.securityNote)} The code will remain active for 10 minutes.</p>
          <div style="border-top:1px solid #f0f0f3;margin:0 auto 24px;max-width:380px;"></div>
          <p style="margin:0;font-size:13px;line-height:1.5;color:#71717a;">VouchFlow, effortless customer review workflows for your business.</p>
          ${linksRow}
          <p style="margin:18px 0 0;font-size:12px;line-height:1.5;color:#a1a1aa;">&copy; 2026 VouchFlow. All rights reserved.</p>
        </td>
      </tr>
    </table>
  </body>
</html>`;
  }

  private buildEmailCopy(purpose: AuthOtpPurpose, code: string): {
    subject: string;
    body: string;
    html: string;
  } {
    switch (purpose) {
      case "SIGNUP_VERIFY": {
        const heading = "Verify your VouchFlow sign-up";
        const lead = "We have received a sign-up attempt with the following code. Please enter it in the browser window where you started signing up for VouchFlow.";
        const securityNote = "If you did not attempt to sign up but received this email, please disregard it.";
        return {
          subject: heading,
          body: [heading, "", lead, "", code, "", `${securityNote} The code will remain active for 10 minutes.`].join("\n"),
          html: this.renderOtpHtml({ heading, lead, code, securityNote }),
        };
      }
      case "LOGIN_VERIFY": {
        const heading = "Verify your VouchFlow sign-in";
        const lead = "We have received a sign-in attempt with the following code. Please enter it in the browser window where you started signing in to VouchFlow.";
        const securityNote = "If you did not attempt to sign in but received this email, please disregard it or reset your password.";
        return {
          subject: heading,
          body: [heading, "", lead, "", code, "", `${securityNote} The code will remain active for 10 minutes.`].join("\n"),
          html: this.renderOtpHtml({ heading, lead, code, securityNote }),
        };
      }
      case "PASSWORD_RESET": {
        const heading = "Reset your VouchFlow password";
        const lead = "We have received a password reset request with the following code. Please enter it in the browser window where you started resetting your password.";
        const securityNote = "If you did not request a password reset but received this email, please disregard it.";
        return {
          subject: heading,
          body: [heading, "", lead, "", code, "", `${securityNote} The code will remain active for 10 minutes.`].join("\n"),
          html: this.renderOtpHtml({ heading, lead, code, securityNote }),
        };
      }
    }
  }
  async issueAndSendOtp(email: string, purpose: AuthOtpPurpose): Promise<void> {
    const normalizedEmail = email.trim().toLowerCase();
    const rawCode = String(crypto.randomInt(100000, 1000000));
    const codeHash = this.hashCode(normalizedEmail, purpose, rawCode);
    const expiresAt = new Date(Date.now() + OTP_TTL_MS);

    await prisma.$transaction(async (tx) => {
      await tx.authVerificationCode.updateMany({
        where: {
          email: normalizedEmail,
          purpose,
          consumedAt: null,
        },
        data: { consumedAt: new Date() },
      });

      await tx.authVerificationCode.create({
        data: {
          email: normalizedEmail,
          purpose,
          codeHash,
          expiresAt,
        },
      });
    });

    const { subject, body, html } = this.buildEmailCopy(purpose, rawCode);

    try {
      await this.emailProvider.send({
        to: normalizedEmail,
        subject,
        body,
        html,
      });
    } catch (err) {
      const reason =
        err instanceof Error ? err.message : 'Email provider failed';
      throw new AppError(
        `Unable to send verification email: ${reason}`,
        502,
        'EMAIL_DELIVERY_FAILED'
      );
    }
  }

  async verifyAndConsumeOtp(
    email: string,
    purpose: AuthOtpPurpose,
    code: string
  ): Promise<void> {
    const normalizedEmail = email.trim().toLowerCase();
    const cleanCode = code.replace(/\s+/g, '');

    if (!/^\d{6}$/.test(cleanCode)) {
      throw AppError.badRequest(
        'Please enter a valid 6-digit verification code',
        'INVALID_OTP_FORMAT'
      );
    }

    const record = await prisma.authVerificationCode.findFirst({
      where: {
        email: normalizedEmail,
        purpose,
        consumedAt: null,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!record) {
      throw AppError.badRequest(
        'No active verification code found. Please request a new code.',
        'OTP_NOT_FOUND'
      );
    }

    if (record.expiresAt.getTime() < Date.now()) {
      await prisma.authVerificationCode.update({
        where: { id: record.id },
        data: { consumedAt: new Date() },
      });
      throw AppError.badRequest(
        'Verification code has expired. Please request a new code.',
        'OTP_EXPIRED'
      );
    }

    if (record.attempts >= MAX_OTP_ATTEMPTS) {
      await prisma.authVerificationCode.update({
        where: { id: record.id },
        data: { consumedAt: new Date() },
      });
      throw AppError.badRequest(
        'Too many invalid attempts. Please request a new verification code.',
        'OTP_MAX_ATTEMPTS'
      );
    }

    const expectedHash = this.hashCode(normalizedEmail, purpose, cleanCode);
    if (record.codeHash !== expectedHash) {
      await prisma.authVerificationCode.update({
        where: { id: record.id },
        data: { attempts: { increment: 1 } },
      });
      throw AppError.badRequest(
        'Incorrect verification code. Please try again.',
        'INVALID_OTP_CODE'
      );
    }

    await prisma.authVerificationCode.update({
      where: { id: record.id },
      data: { consumedAt: new Date() },
    });
  }
}
