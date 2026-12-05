import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthController } from '../src/api/controllers/AuthController.js';
import { globalErrorHandler } from '../src/api/middlewares/errorHandler.js';
import { prisma } from '../src/infrastructure/database/prismaClient.js';
import {
  IMessagingProvider,
  SendMessageInput,
  SendMessageResult,
} from '../src/infrastructure/messaging/MessageDispatchers.js';
import { AuthOtpService } from '../src/shared/auth/authOtpService.js';

interface CapturedEmail {
  to: string;
  subject: string;
  body: string;
  code: string;
}

class InMemoryTestEmailProvider implements IMessagingProvider {
  public sentEmails: CapturedEmail[] = [];

  async send(input: SendMessageInput): Promise<SendMessageResult> {
    const match = input.body.match(/\b(\d{6})\b/);
    const code = match ? match[1] : '';
    this.sentEmails.push({
      to: input.to,
      subject: input.subject ?? '',
      body: input.body,
      code,
    });
    return { providerMessageId: `test_msg_${this.sentEmails.length}` };
  }

  latestCodeFor(email: string): string {
    const normalized = email.trim().toLowerCase();
    const record = [...this.sentEmails]
      .reverse()
      .find((entry) => entry.to.toLowerCase() === normalized);
    if (!record || !record.code) {
      throw new Error(`No 6-digit OTP captured for ${normalized}`);
    }
    return record.code;
  }
}

function getErrorCode(body: Record<string, unknown>): unknown {
  return typeof body.error === 'string'
    ? body.error
    : (body.errorCode ?? body.code);
}

describe('Auth & 6-Digit OTP Integration Flow', () => {
  const emailProvider = new InMemoryTestEmailProvider();
  const otpService = new AuthOtpService(emailProvider);
  const authController = new AuthController(otpService);

  const app = express();
  app.use(express.json());
  app.post('/api/auth/signup', authController.signup);
  app.post('/api/auth/login', authController.login);
  app.post('/api/auth/verify-code', authController.verifyCode);
  app.post('/api/auth/resend-code', authController.resendCode);
  app.post('/api/auth/forgot-password', authController.forgotPassword);
  app.post('/api/auth/reset-password', authController.resetPassword);
  app.use(globalErrorHandler);

  const uniqueSuffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const testEmail = `owner_${uniqueSuffix}@vouchflow.test`;
  const unregisteredEmail = `missing_${uniqueSuffix}@vouchflow.test`;
  const initialPassword = 'Password1!';
  const updatedPassword = 'NewPassword2@';
  let createdBusinessId: string | null = null;

  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.authVerificationCode.deleteMany({
      where: { email: { in: [testEmail, unregisteredEmail] } },
    });
    await prisma.user.deleteMany({
      where: { email: testEmail },
    });
    if (createdBusinessId) {
      await prisma.business.deleteMany({
        where: { id: createdBusinessId },
      });
    }
    await prisma.$disconnect();
  });

  it('rejects signup when password fails strong password policy', async () => {
    const weakPasswords = [
      'Short1!',
      'lowercase1!',
      'NoDigitsHere!',
      'NoSpecial123',
    ];

    for (const weakPassword of weakPasswords) {
      const res = await request(app).post('/api/auth/signup').send({
        name: 'Zain Test',
        email: testEmail,
        password: weakPassword,
        businessName: 'VouchFlow Test Cafe',
        reviewUrl: 'https://g.page/r/test-review',
      });

      expect(res.status).toBe(400);
      expect(getErrorCode(res.body)).toBe('VALIDATION_ERROR');
    }
  });

  it('completes owner signup, dispatches SIGNUP_VERIFY OTP, and activates session', async () => {
    const signupRes = await request(app).post('/api/auth/signup').send({
      name: 'Zain Test',
      email: testEmail,
      password: initialPassword,
      businessName: 'VouchFlow Test Cafe',
      reviewUrl: 'https://g.page/r/test-review',
      defaultChannel: 'EMAIL',
      cooldownDays: 14,
    });

    expect(signupRes.status).toBe(201);
    expect(signupRes.body.requiresVerification).toBe(true);
    expect(signupRes.body.purpose).toBe('SIGNUP_VERIFY');

    const capturedCode = emailProvider.latestCodeFor(testEmail);
    expect(capturedCode).toMatch(/^\d{6}$/);

    // Reject an incorrect 6-digit code first
    const wrongVerifyRes = await request(app)
      .post('/api/auth/verify-code')
      .send({
        email: testEmail,
        purpose: 'SIGNUP_VERIFY',
        code: capturedCode === '000000' ? '111111' : '000000',
      });

    expect(wrongVerifyRes.status).toBe(400);
    expect(getErrorCode(wrongVerifyRes.body)).toBe('INVALID_OTP_CODE');

    // Verify with the real captured code
    const verifyRes = await request(app).post('/api/auth/verify-code').send({
      email: testEmail,
      purpose: 'SIGNUP_VERIFY',
      code: capturedCode,
    });

    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.token).toBeTypeOf('string');
    expect(verifyRes.body.user.email).toBe(testEmail);
    expect(verifyRes.body.user.isVerified).toBe(true);
    expect(verifyRes.body.business.name).toBe('VouchFlow Test Cafe');

    createdBusinessId = verifyRes.body.business.id;
  });

  it('requires LOGIN_VERIFY 2FA code on sign-in and issues JWT upon verification', async () => {
    const loginRes = await request(app).post('/api/auth/login').send({
      email: testEmail,
      password: initialPassword,
    });

    expect(loginRes.status).toBe(200);
    expect(loginRes.body.requiresVerification).toBe(true);
    expect(loginRes.body.purpose).toBe('LOGIN_VERIFY');

    const loginCode = emailProvider.latestCodeFor(testEmail);
    expect(loginCode).toMatch(/^\d{6}$/);

    const verifyLoginRes = await request(app)
      .post('/api/auth/verify-code')
      .send({
        email: testEmail,
        purpose: 'LOGIN_VERIFY',
        code: loginCode,
      });

    expect(verifyLoginRes.status).toBe(200);
    expect(verifyLoginRes.body.token).toBeTypeOf('string');
    expect(verifyLoginRes.body.user.email).toBe(testEmail);
  });

  it('locks OTP verification after 5 failed attempts with OTP_MAX_ATTEMPTS', async () => {
    const loginRes = await request(app).post('/api/auth/login').send({
      email: testEmail,
      password: initialPassword,
    });
    expect(loginRes.status).toBe(200);

    const realCode = emailProvider.latestCodeFor(testEmail);
    const wrongCode = realCode === '999999' ? '888888' : '999999';

    // Burn all 5 allowed attempts with incorrect codes
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const attemptRes = await request(app)
        .post('/api/auth/verify-code')
        .send({
          email: testEmail,
          purpose: 'LOGIN_VERIFY',
          code: wrongCode,
        });

      expect(attemptRes.status).toBe(400);
      expect(getErrorCode(attemptRes.body)).toBe('INVALID_OTP_CODE');
    }

    // 6th attempt—even with the real code—must be locked out
    const lockedRes = await request(app)
      .post('/api/auth/verify-code')
      .send({
        email: testEmail,
        purpose: 'LOGIN_VERIFY',
        code: realCode,
      });

    expect([400, 429]).toContain(lockedRes.status);
    expect(getErrorCode(lockedRes.body)).toBe('OTP_MAX_ATTEMPTS');
  });

  it('rejects expired OTP codes after 10 minutes with OTP_EXPIRED', async () => {
    const forgotRes = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: testEmail });

    expect(forgotRes.status).toBe(200);
    const expiredCode = emailProvider.latestCodeFor(testEmail);

    // Simulate 11 minutes passing by backdating expiresAt in PostgreSQL
    await prisma.authVerificationCode.updateMany({
      where: {
        email: testEmail,
        purpose: 'PASSWORD_RESET',
        consumedAt: null,
      },
      data: {
        expiresAt: new Date(Date.now() - 11 * 60 * 1000),
      },
    });

    const resetRes = await request(app)
      .post('/api/auth/reset-password')
      .send({
        email: testEmail,
        code: expiredCode,
        newPassword: updatedPassword,
      });

    expect(resetRes.status).toBe(400);
    expect(getErrorCode(resetRes.body)).toBe('OTP_EXPIRED');
  });

  it('returns enumeration-safe 200 responses for unregistered emails on forgot-password and resend-code without dispatching OTPs', async () => {
    const forgotRes = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: unregisteredEmail });

    expect(forgotRes.status).toBe(200);
    expect(String(forgotRes.body.message)).toContain('If an account exists for that email address');
    expect(() => emailProvider.latestCodeFor(unregisteredEmail)).toThrow();

    const resendRes = await request(app)
      .post('/api/auth/resend-code')
      .send({ email: unregisteredEmail, purpose: 'PASSWORD_RESET' });

    expect(resendRes.status).toBe(200);
    expect(String(resendRes.body.message)).toContain('If an account exists for that email address');
    expect(() => emailProvider.latestCodeFor(unregisteredEmail)).toThrow();
  });

  it('resets password via PASSWORD_RESET OTP, enforces strong password rules, and invalidates old password', async () => {
    const forgotRes = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: testEmail });

    expect(forgotRes.status).toBe(200);
    expect(forgotRes.body.requiresVerification).toBe(true);
    expect(forgotRes.body.purpose).toBe('PASSWORD_RESET');

    const resetCode = emailProvider.latestCodeFor(testEmail);
    expect(resetCode).toMatch(/^\d{6}$/);

    // Reject weak new password
    const weakResetRes = await request(app)
      .post('/api/auth/reset-password')
      .send({
        email: testEmail,
        code: resetCode,
        newPassword: 'weak',
      });

    expect(weakResetRes.status).toBe(400);
    expect(getErrorCode(weakResetRes.body)).toBe('VALIDATION_ERROR');

    // Reset with strong password
    const validResetRes = await request(app)
      .post('/api/auth/reset-password')
      .send({
        email: testEmail,
        code: resetCode,
        newPassword: updatedPassword,
      });

    expect(validResetRes.status).toBe(200);
    expect(validResetRes.body.token).toBeTypeOf('string');

    // Old password must now be rejected
    const oldPasswordLogin = await request(app).post('/api/auth/login').send({
      email: testEmail,
      password: initialPassword,
    });
    expect(oldPasswordLogin.status).toBe(401);

    // New password must succeed
    const newPasswordLogin = await request(app).post('/api/auth/login').send({
      email: testEmail,
      password: updatedPassword,
    });
    expect(newPasswordLogin.status).toBe(200);
    expect(newPasswordLogin.body.purpose).toBe('LOGIN_VERIFY');
  });
});
