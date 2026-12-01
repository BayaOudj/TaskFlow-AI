import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

vi.mock('../../src/prisma.js', () => ({ prisma: { user: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() } } }));
import { prisma } from '../../src/prisma.js';
import { createApp } from '../../src/app.js';

const secret = 'a-long-test-secret-with-at-least-32-characters';
const app = createApp();
const find = vi.mocked(prisma.user.findUnique);
const update = vi.mocked(prisma.user.update);
const token = (userId: string) => jwt.sign({}, secret, { subject: userId, expiresIn: 3600 });

beforeEach(() => { vi.resetAllMocks(); process.env.JWT_SECRET = secret; });

describe('BE-006 availability routes', () => {
  it('reads only the authenticated user availability', async () => {
    find.mockResolvedValueOnce({ dailyAvailableMinutes: 480 } as never);
    const response = await request(app).get('/api/v1/users/me/availability').set('Authorization', `Bearer ${token('user-a')}`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ dailyAvailableMinutes: 480 });
    expect(find).toHaveBeenCalledWith({ where: { id: 'user-a' }, select: { dailyAvailableMinutes: true } });
  });

  it('updates only the authenticated user and enforces BE-006 bounds', async () => {
    update.mockResolvedValueOnce({ dailyAvailableMinutes: 180 } as never);
    const response = await request(app).patch('/api/v1/users/me/availability').set('Authorization', `Bearer ${token('user-a')}`).send({ dailyAvailableMinutes: 180 });
    expect(response.status).toBe(200);
    expect(update).toHaveBeenCalledWith({ where: { id: 'user-a' }, data: { dailyAvailableMinutes: 180 }, select: { dailyAvailableMinutes: true } });
    const invalid = await request(app).patch('/api/v1/users/me/availability').set('Authorization', `Bearer ${token('user-a')}`).send({ dailyAvailableMinutes: 0 });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects missing or invalid tokens', async () => {
    expect((await request(app).get('/api/v1/users/me/availability')).status).toBe(401);
    expect((await request(app).get('/api/v1/users/me/availability').set('Authorization', 'Bearer invalid')).status).toBe(401);
  });
});
