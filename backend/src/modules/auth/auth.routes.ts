import { Router, type RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { RouteModule } from '../../routes/route-module.js';
import { AppError } from '../../shared/errors.js';
import { prisma } from '../../prisma.js';
import { authenticate } from './auth.middleware.js';
import { loginSchema, registerSchema } from './auth.schema.js';
import { login, publicUserSelect, register } from './auth.service.js';

const registerController: RequestHandler = async (req, res) => {
  const user = await register(registerSchema.parse(req.body));
  if (!user) throw new AppError(409, 'EMAIL_ALREADY_REGISTERED', 'Email already registered');
  res.status(201).json(user);
};

const loginController: RequestHandler = async (req, res) => {
  const input = loginSchema.parse(req.body);
  const result = await login(input.email, input.password);
  if (!result) throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid credentials');
  res.json(result);
};

const meController: RequestHandler = async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.userId! }, select: publicUserSelect });
  if (!user) throw new AppError(401, 'UNAUTHORIZED', 'Authentication is required');
  res.json({ user });
};

export const authRouter = Router();
export const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });
authRouter.post('/register', registerController);
authRouter.post('/login', loginLimiter, loginController);
authRouter.get('/me', authenticate, meController);

export const authRouteModule: RouteModule = { name: 'auth', basePath: '/auth', router: authRouter };
