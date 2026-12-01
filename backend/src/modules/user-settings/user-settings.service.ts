import { prisma } from '../../prisma.js';

const availabilitySelect = { dailyAvailableMinutes: true } as const;

export function getAvailability(userId: string) {
  return prisma.user.findUnique({ where: { id: userId }, select: availabilitySelect });
}

export async function updateAvailability(userId: string, dailyAvailableMinutes: number) {
  try {
    return await prisma.user.update({ where: { id: userId }, data: { dailyAvailableMinutes }, select: availabilitySelect });
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2025') return null;
    throw error;
  }
}
