import type { RequestHandler } from 'express';
import { verifyAccessToken } from './auth.service.js';
import { AppError } from '../../shared/errors.js';

export const authenticate: RequestHandler = (req, _res, next) => {
  const match = /^Bearer ([^\s]+)$/i.exec(req.get('authorization') ?? '');
  const token = match?.[1];
  const userId = token ? verifyAccessToken(token) : null;
  if (!userId) {
    next(new AppError(401, 'UNAUTHORIZED', 'Authentication is required'));
    return;
  }
  req.userId = userId;
  next();
};
