import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createBackendApp } from '../src/app';
import { env } from '../src/config/env';

describe('local web CORS', () => {
  it('allows the Vite loopback origin used by the frontend', async () => {
    env.CORS_ORIGINS = '';
    const app = createBackendApp({} as PrismaClient);

    const response = await request(app)
      .options('/api/v1/auth/otp/request')
      .set('Origin', 'http://127.0.0.1:5173')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,x-requested-with');

    expect(response.headers['access-control-allow-origin']).toBe('http://127.0.0.1:5173');
    expect(response.headers['access-control-allow-credentials']).toBe('true');
  });

  it('does not allow a lookalike loopback DNS host', async () => {
    env.CORS_ORIGINS = '';
    const app = createBackendApp({} as PrismaClient);

    const response = await request(app)
      .options('/api/v1/auth/otp/request')
      .set('Origin', 'http://127.0.0.1.attacker.example:5173')
      .set('Access-Control-Request-Method', 'POST');

    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});
