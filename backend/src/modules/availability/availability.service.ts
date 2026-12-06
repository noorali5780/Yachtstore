import type { PrismaClient } from '@prisma/client';
import { BadRequestError } from '../../utils/errors.js';
import {
  calculateCalendarDays,
  formatCalendarDate,
  getSouthFloridaToday,
  parseCalendarDate
} from '../../utils/dates.js';
import { findYachtByIdOrSlug } from '../pricing/pricing.service.js';

export interface AvailabilityConflict {
  type: 'CONFIRMED_BOOKING' | 'CHECKOUT_HOLD' | 'AVAILABILITY_BLOCK' | 'MAINTENANCE_PERIOD';
  startDate: string;
  endDate: string;
  reason: string;
}

export interface AvailabilityCheckResult {
  yachtId: string;
  yachtSlug: string;
  yachtName: string;
  startDate: string;
  endDate: string;
  durationDays: number;
  available: boolean;
  conflicts: AvailabilityConflict[];
}

export async function checkYachtAvailability(
  prisma: PrismaClient,
  yachtIdOrSlug: string,
  startDateStr: string,
  endDateStr: string,
  options: { excludeBookingId?: string; excludeCustomerId?: string; now?: Date } = {}
): Promise<AvailabilityCheckResult> {
  const yacht = await findYachtByIdOrSlug(prisma, yachtIdOrSlug);
  if (!yacht) {
    throw new BadRequestError(`Yacht '${yachtIdOrSlug}' is not available.`);
  }

  const now = options.now ?? new Date();
  const todayStr = getSouthFloridaToday(now);
  const startDate = parseCalendarDate(startDateStr);
  const endDate = parseCalendarDate(endDateStr);

  if (startDateStr < todayStr) {
    throw new BadRequestError('Start date cannot be in the past (America/New_York timezone).');
  }

  const durationDays = calculateCalendarDays(startDateStr, endDateStr);
  const minDays = Math.max(3, yacht.minCharterDays || 3);
  if (durationDays < minDays) {
    throw new BadRequestError(
      `Minimum charter duration is ${minDays} calendar days.`
    );
  }

  const [confirmedBookings, activePendingHolds, blocks, maintenance] = await Promise.all([
    prisma.booking.findMany({
      where: {
        yachtId: yacht.id,
        status: 'CONFIRMED',
        id: options.excludeBookingId ? { not: options.excludeBookingId } : undefined,
        startDate: { lt: endDate },
        endDate: { gt: startDate }
      },
      select: { startDate: true, endDate: true }
    }),
    prisma.booking.findMany({
      where: {
        yachtId: yacht.id,
        status: { in: ['PENDING', 'APPROVED', 'ENQUIRY'] },
        id: options.excludeBookingId ? { not: options.excludeBookingId } : undefined,
        ...(options.excludeCustomerId ? { customerId: { not: options.excludeCustomerId } } : {}),
        OR: [{ holdExpiresAt: { gt: now } }, { paymentStatus: 'PROCESSING' }],
        startDate: { lt: endDate },
        endDate: { gt: startDate }
      },
      select: { startDate: true, endDate: true, holdExpiresAt: true }
    }),
    prisma.availabilityBlock.findMany({
      where: {
        yachtId: yacht.id,
        startDate: { lt: endDate },
        endDate: { gt: startDate }
      },
      select: { startDate: true, endDate: true, blockType: true }
    }),
    prisma.maintenancePeriod.findMany({
      where: {
        yachtId: yacht.id,
        startDate: { lt: endDate },
        endDate: { gt: startDate }
      },
      select: { startDate: true, endDate: true }
    })
  ]);

  const conflicts: AvailabilityConflict[] = [
    ...confirmedBookings.map((b) => ({
      type: 'CONFIRMED_BOOKING' as const,
      startDate: formatCalendarDate(b.startDate),
      endDate: formatCalendarDate(b.endDate),
      reason: 'Reserved charter dates'
    })),
    ...activePendingHolds.map((h) => ({
      type: 'CHECKOUT_HOLD' as const,
      startDate: formatCalendarDate(h.startDate),
      endDate: formatCalendarDate(h.endDate),
      reason: 'Temporarily held in active guest checkout'
    })),
    ...blocks.map((b) => ({
      type: 'AVAILABILITY_BLOCK' as const,
      startDate: formatCalendarDate(b.startDate),
      endDate: formatCalendarDate(b.endDate),
      reason: `Vessel ${b.blockType.toLowerCase()}`
    })),
    ...maintenance.map((m) => ({
      type: 'MAINTENANCE_PERIOD' as const,
      startDate: formatCalendarDate(m.startDate),
      endDate: formatCalendarDate(m.endDate),
      reason: 'Scheduled maintenance'
    }))
  ];

  return {
    yachtId: yacht.id,
    yachtSlug: yacht.slug,
    yachtName: yacht.name,
    startDate: startDateStr,
    endDate: endDateStr,
    durationDays,
    available: conflicts.length === 0,
    conflicts
  };
}
