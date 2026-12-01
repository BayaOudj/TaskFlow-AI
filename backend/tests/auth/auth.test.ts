import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

vi.mock('../../src/prisma.js', () => ({ prisma: { user: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() } } }));
import { prisma } from '../../src/prisma.js';
import { createApp } from '../../src/app.js';
import { loginLimiter } from '../../src/modules/auth/auth.routes.js';

const secret = 'a-long-test-secret-with-at-least-32-characters';
const app = createApp();
const user = { id: 'user-1', name: 'Demo', email: 'demo@example.com', dailyAvailableMinutes: 480, createdAt: new Date(), updatedAt: new Date() };
const find = vi.mocked(prisma.user.findUnique);
const create = vi.mocked(prisma.user.create);

beforeEach(() => {
  vi.resetAllMocks();
  process.env.JWT_SECRET = secret;
  loginLimiter.resetKey('::/56');
  loginLimiter.resetKey('::1/128');
  loginLimiter.resetKey('::1');
  loginLimiter.resetKey('::ffff:127.0.0.1');
  loginLimiter.resetKey('127.0.0.1');
});

describe('BE-002 authentication routes', () => {
  it('registers an account without returning a password hash', async () => {
    find.mockResolvedValueOnce(null as never);
    create.mockResolvedValueOnce(user as never);
    const response = await request(app).post('/api/v1/auth/register').send({ name: 'Demo', email: ' DEMO@example.com ', password: 'password123' });
    expect(response.status).toBe(201);
    expect(response.body).not.toHaveProperty('passwordHash');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ email: 'demo@example.com' }) }));
  });

  it('returns the authenticated user from a valid JWT', async () => {
    const token = jwt.sign({}, secret, { subject: user.id, expiresIn: 3600 });
    find.mockResolvedValueOnce(user as never);
    const response = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${token}`);
    expect(response.status).toBe(200);
    expect(response.body.user).not.toHaveProperty('passwordHash');
  });

  it('uses the shared error envelope for invalid credentials', async () => {
    find.mockResolvedValueOnce(null as never);
    const response = await request(app).post('/api/v1/auth/login').send({ email: user.email, password: 'password123' });
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('INVALID_CREDENTIALS');
  });
});
