import type { RouteModule } from './route-module.js';

/**
 * Central route registry. Feature owners append their module here, e.g.
 *   import { tasksRouteModule } from '../modules/tasks/tasks.routes.js';
 *   export const routeModules: RouteModule[] = [tasksRouteModule];
 *
 * Kept intentionally empty by BE-004: auth, task CRUD and planner HTTP
 * endpoints belong to their respective tasks.
 */
export const routeModules: RouteModule[] = [];
