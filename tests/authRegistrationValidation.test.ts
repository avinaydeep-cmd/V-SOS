import express from 'express';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { errorHandlerMiddleware } from '../src/common/errors';
import { createAuthRouter } from '../src/modules/auth/auth.routes';
import { AuthService } from '../src/modules/auth/auth.service';

const sessionResult = {
  accessToken: 'access-token',
  refreshToken: 'rotated-refresh-token-value-1234567890',
  user: {
    sub: 'user-id',
    sessionId: 'session-id',
    role: 'RIDER' as const,
    phone: '+919000000000',
    name: 'Test Rider',
    garageBranchIds: [],
    showroomBranchIds: [],
  },
};

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/auth', createAuthRouter({} as PrismaClient));
  app.use(errorHandlerMiddleware);
  return app;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('registration input validation', () => {
  it('logs allowlisted details from plain-object provider errors without exposing them in the response', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = express();
    app.get('/provider-error', (_req, _res, next) => {
      next({
        statusCode: 401,
        error: {
          code: 'BAD_REQUEST_ERROR',
          description: 'Authentication failed',
          secret: 'must-not-be-logged',
        },
      });
    });
    app.use(errorHandlerMiddleware);

    const response = await request(app).get('/provider-error');

    expect(response.status).toBe(500);
    expect(response.body.error.message).toBe('An unexpected server error occurred. Please try again.');
    expect(errorLog).toHaveBeenCalledWith(
      '[API_ERROR]',
      JSON.stringify({
        statusCode: 401,
        'provider.code': 'BAD_REQUEST_ERROR',
        'provider.description': 'Authentication failed',
      })
    );
    expect(errorLog.mock.calls[0][1]).not.toContain('must-not-be-logged');
  });

  it('rejects invalid phone characters and whitespace-only rider names', async () => {
    const register = vi
      .spyOn(AuthService.prototype, 'registerWithPassword')
      .mockResolvedValue(sessionResult);
    const app = createApp();

    const invalidPhone = await request(app).post('/api/v1/auth/password/register').send({
      countryCode: '+91',
      phone: '91210AB220',
      password: 'secure-password',
      fullName: 'Ananya Reddy',
    });
    const invalidName = await request(app).post('/api/v1/auth/password/register').send({
      countryCode: '+91',
      phone: '9121088220',
      password: 'secure-password',
      fullName: '   ',
    });

    expect(invalidPhone.status).toBe(400);
    expect(invalidName.status).toBe(400);
    expect(register).not.toHaveBeenCalled();
  });

  it('trims valid rider details before creating the account', async () => {
    const register = vi
      .spyOn(AuthService.prototype, 'registerWithPassword')
      .mockResolvedValue(sessionResult);

    const response = await request(createApp())
      .post('/api/v1/auth/password/register')
      .send({
        countryCode: '+91',
        phone: ' 91210 88220 ',
        password: 'secure-password',
        fullName: ' Ananya Reddy ',
      });

    expect(response.status).toBe(201);
    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({ phone: '91210 88220', fullName: 'Ananya Reddy' })
    );
  });

  it('rejects blank partner business names and addresses', async () => {
    const register = vi
      .spyOn(AuthService.prototype, 'registerPartnerWithPassword')
      .mockResolvedValue(sessionResult);

    const response = await request(createApp())
      .post('/api/v1/auth/partner/register')
      .send({
        accountType: 'GARAGE',
        countryCode: '+91',
        phone: '9121088220',
        password: 'secure-password',
        fullName: 'Ananya Reddy',
        businessName: '   ',
        area: 'Madhapur',
        address: '    ',
      });

    expect(response.status).toBe(400);
    expect(register).not.toHaveBeenCalled();
  });
});
