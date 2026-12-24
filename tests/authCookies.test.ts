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

describe('web and native refresh token delivery', () => {
  it('rotates a web refresh cookie without returning the refresh token in JSON', async () => {
    const refreshSession = vi
      .spyOn(AuthService.prototype, 'refreshSession')
      .mockResolvedValue(sessionResult);

    const response = await request(createApp())
      .post('/api/v1/auth/refresh')
      .set('X-Requested-With', 'BikeSOS')
      .set('Cookie', 'bikesos_refresh=old-refresh-token-value-1234567890')
      .send({ platform: 'web' });

    expect(response.status).toBe(200);
    expect(refreshSession).toHaveBeenCalledWith('old-refresh-token-value-1234567890');
    expect(response.body.data).toMatchObject({ accessToken: 'access-token' });
    expect(response.body.data.refreshToken).toBeUndefined();
    expect(response.headers['set-cookie'][0]).toContain('HttpOnly');
  });

  it('returns a refresh token to the native app and rejects browser platform spoofing', async () => {
    const refreshSession = vi
      .spyOn(AuthService.prototype, 'refreshSession')
      .mockResolvedValue(sessionResult);

    const nativeResponse = await request(createApp())
      .post('/api/v1/auth/refresh')
      .set('Origin', 'capacitor://localhost')
      .set('X-Requested-With', 'BikeSOS')
      .send({ platform: 'android', refreshToken: 'native-refresh-token-value-1234567890' });

    expect(nativeResponse.status).toBe(200);
    expect(nativeResponse.body.data.refreshToken).toBe(sessionResult.refreshToken);
    expect(nativeResponse.headers['set-cookie']).toBeUndefined();

    const browserResponse = await request(createApp())
      .post('/api/v1/auth/refresh')
      .set('Origin', 'https://app.example')
      .set('X-Requested-With', 'BikeSOS')
      .send({ platform: 'android', refreshToken: 'browser-refresh-token-value-1234567890' });

    expect(browserResponse.status).toBe(200);
    expect(browserResponse.body.data.refreshToken).toBeUndefined();
    expect(browserResponse.headers['set-cookie'][0]).toContain('HttpOnly');
    expect(refreshSession).toHaveBeenCalledTimes(2);
  });
});
