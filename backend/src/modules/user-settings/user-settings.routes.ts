import { Router, type RequestHandler } from 'express';
import type { RouteModule } from '../../routes/route-module.js';
import { AppError } from '../../shared/errors.js';
import { authenticate } from '../auth/auth.middleware.js';
import { availabilitySchema } from './user-settings.schema.js';
import { getAvailability, updateAvailability } from './user-settings.service.js';

const getAvailabilityController: RequestHandler = async (req, res) => {
  const availability = await getAvailability(req.userId!);
  if (!availability) throw new AppError(401, 'UNAUTHORIZED', 'Authentication is required');
  res.json(availability);
};

const updateAvailabilityController: RequestHandler = async (req, res) => {
  const input = availabilitySchema.parse(req.body);
  const availability = await updateAvailability(req.userId!, input.dailyAvailableMinutes);
  if (!availability) throw new AppError(401, 'UNAUTHORIZED', 'Authentication is required');
  res.json(availability);
};

export const userSettingsRouter = Router();
userSettingsRouter.use(authenticate);
userSettingsRouter.get('/me/availability', getAvailabilityController);
userSettingsRouter.patch('/me/availability', updateAvailabilityController);

export const userSettingsRouteModule: RouteModule = { name: 'users', basePath: '/users', router: userSettingsRouter };
