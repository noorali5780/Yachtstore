import { Prisma } from '@prisma/client';
import type {
  AdditionalService,
  CharterStyle,
  PricingRule,
  PricingStatus,
  PrismaClient,
  Yacht
} from '@prisma/client';
import { BadRequestError } from '../../utils/errors.js';
import {
  calculateCalendarDays,
  formatCalendarDate,
  getSouthFloridaToday,
  parseCalendarDate
} from '../../utils/dates.js';

export interface QuoteInput {
  yachtIdOrSlug: string;
  startDate: string;
  endDate: string;
  adults: number;
  children: number;
  charterStyle: CharterStyle;
  serviceIds?: string[];
  discountCode?: string;
}

export interface AppliedRuleItem {
  ruleId: string;
  name: string;
  ruleType: string;
  amountCents: number;
  description: string;
}

export interface ServiceLineItem {
  serviceId: string;
  slug: string;
  name: string;
  pricingUnit: string;
  quantity: number;
  unitPriceCents: number;
  totalCents: number;
}

export interface PricingQuoteResult {
  yachtId: string;
  yachtSlug: string;
  yachtName: string;
  startDate: string;
  endDate: string;
  durationDays: number;
  adults: number;
  children: number;
  totalGuests: number;
  charterStyle: CharterStyle;
  pricingStatus: PricingStatus;
  pricingStatusReason: string | null;
  currency: 'USD';
  baseRateCents: number;
  rateBasisLabel: string;
  seasonalAdjustmentCents: number;
  weekendAdjustmentCents: number;
  guestSurchargeCents: number;
  extrasCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
  appliedRules: AppliedRuleItem[];
  services: ServiceLineItem[];
  disclaimer: string;
}

// Both charter dates represent UTC midnights. Rule end dates are inclusive.
function countMatchingDays(rule: PricingRule, start: Date, end: Date): number {
  const dayMs = 86_400_000;
  const first = Math.max(start.getTime(), rule.startDate?.getTime() ?? start.getTime());
  const until = Math.min(end.getTime(), rule.endDate ? rule.endDate.getTime() + dayMs : end.getTime());
  const days = Math.max(0, Math.round((until - first) / dayMs));
  if (!rule.daysOfWeek.length) return days;
  const firstWeekday = new Date(first).getUTCDay();
  let count = 0;
  for (const weekday of new Set(rule.daysOfWeek)) {
    const offset = (weekday - firstWeekday + 7) % 7;
    if (offset < days) count += 1 + Math.floor((days - 1 - offset) / 7);
  }
  return count;
}

function percentageCents(amount: number, percent: PricingRule['percentageDelta']): number {
  return new Prisma.Decimal(amount)
    .times(percent ?? 0)
    .div(100)
    .toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_CEIL)
    .toNumber();
}

export async function findYachtByIdOrSlug(prisma: PrismaClient, idOrSlug: string): Promise<Yacht | null> {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    idOrSlug
  );
  if (isUuid) {
    return prisma.yacht.findFirst({
      where: { id: idOrSlug, isArchived: false, isVisible: true }
    });
  }
  return prisma.yacht.findFirst({
    where: { slug: idOrSlug, isArchived: false, isVisible: true }
  });
}

export async function calculateAuthoritativeQuote(
  prisma: PrismaClient,
  input: QuoteInput,
  options: { now?: Date; strictDiscountValidation?: boolean } = {}
): Promise<PricingQuoteResult> {
  const yacht = await findYachtByIdOrSlug(prisma, input.yachtIdOrSlug);
  if (!yacht) {
    throw new BadRequestError(`Yacht '${input.yachtIdOrSlug}' is not available.`);
  }

  const todayStr = getSouthFloridaToday(options.now);
  const startDateObj = parseCalendarDate(input.startDate);
  const endDateObj = parseCalendarDate(input.endDate);
  if (input.startDate < todayStr) {
    throw new BadRequestError('Start date cannot be in the past (America/New_York timezone).');
  }

  const durationDays = calculateCalendarDays(input.startDate, input.endDate);
  if (durationDays <= 0) {
    throw new BadRequestError('End date must be strictly after start date.');
  }

  const minDays = Math.max(3, yacht.minCharterDays || 3);
  if (durationDays < minDays) {
    throw new BadRequestError(
      `Minimum charter duration for ${yacht.name} is ${minDays} calendar days.`
    );
  }

  const adults = Math.trunc(input.adults);
  const children = Math.trunc(input.children);
  const totalGuests = adults + children;
  if (adults < 1 || children < 0 || totalGuests < 1) {
    throw new BadRequestError('At least 1 adult guest is required and children cannot be negative.');
  }

  let pricingStatus: PricingStatus = 'ESTIMATED';
  const reasons: string[] = [];
  let baseRateCents = 0;
  let rateBasisLabel = '';

  if (input.charterStyle === 'OVERNIGHT') {
    if (!yacht.overnightHireEst && !yacht.published3DayBase) {
      throw new BadRequestError(
        `${yacht.name} is configured for day hire only. Please select Day Hire.`
      );
    }

    if (yacht.maxBerths > 0 && totalGuests > yacht.maxBerths) {
      throw new BadRequestError(
        `Party size of ${totalGuests} exceeds the maximum layout berths (${yacht.maxBerths}) for ${yacht.name}. Select day hire or a larger yacht.`
      );
    }

    if (yacht.baseBerths > 0 && totalGuests > yacht.baseBerths) {
      reasons.push(
        `Includes convertible layout accommodations for ${totalGuests} overnight guests (${yacht.baseBerths} standard berths, up to ${yacht.maxBerths} max berths).`
      );
    }

    if (yacht.published3DayBase && durationDays === 3) {
      baseRateCents = yacht.published3DayBase * 100;
      rateBasisLabel = `Published 3-day base ($${yacht.published3DayBase.toLocaleString()} USD)`;
      reasons.push(
        `${yacht.name} published 3-day base ($${yacht.published3DayBase.toLocaleString()}) is applied before optional extras.`
      );
    } else if (yacht.overnightHireEst) {
      baseRateCents = yacht.overnightHireEst * durationDays * 100;
      rateBasisLabel = `$${yacht.overnightHireEst.toLocaleString()}/night × ${durationDays} nights`;
    } else {
      pricingStatus = 'QUOTE_REQUIRED';
      rateBasisLabel = 'Custom charter rate required';
      reasons.push('Overnight charter rate is not configured for instant checkout on this vessel.');
    }
  } else {
    // DAY hire: enforce non-bypassable hull / USCG 12-passenger charter limit (or higher verified superyacht capacity)
    const effectiveMaxDayGuests =
      yacht.maxDayGuests !== null && yacht.maxDayGuests !== undefined
        ? yacht.maxDayGuests
        : Math.max(12, yacht.maxBerths || 0);

    if (totalGuests > effectiveMaxDayGuests) {
      throw new BadRequestError(
        `Party size of ${totalGuests} exceeds maximum day charter capacity (${effectiveMaxDayGuests} guests) for ${yacht.name}.`
      );
    }

    if (yacht.dayHireEst) {
      baseRateCents = yacht.dayHireEst * durationDays * 100;
      rateBasisLabel = `$${yacht.dayHireEst.toLocaleString()}/day (8 hrs/day) × ${durationDays} days`;
    } else {
      pricingStatus = 'QUOTE_REQUIRED';
      rateBasisLabel = 'Custom charter rate required';
      reasons.push('Day charter rate is not configured for instant checkout on this vessel.');
    }

    if (totalGuests > 6) {
      reasons.push(
        `Whole-vessel rate verified for ${totalGuests} day guests (within ${effectiveMaxDayGuests}-guest USCG capacity limit).`
      );
    }
  }

  // Load active pricing rules applicable globally or to this specific yacht
  const rules = await prisma.pricingRule.findMany({
    where: {
      isActive: true,
      OR: [{ yachtId: null }, { yachtId: yacht.id }]
    },
    orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }]
  });

  const dailyBaseCents = durationDays > 0 ? Math.round(baseRateCents / durationDays) : 0;

  let seasonalAdjustmentCents = 0;
  let weekendAdjustmentCents = 0;
  let guestSurchargeCents = 0;
  let discountCents = 0;
  let taxCents = 0;
  let matchedCustomDiscountCode = false;
  const appliedRules: AppliedRuleItem[] = [];

  for (const rule of rules) {
    if (rule.minDays !== null && durationDays < rule.minDays) continue;
    if (rule.maxDays !== null && durationDays > rule.maxDays) continue;
    if (rule.minGuests !== null && totalGuests < rule.minGuests) continue;

    // Holiday / seasonal date range checks require at least one day match
    if (rule.ruleType === 'SEASONAL' || rule.ruleType === 'WEEKEND') {
      const matchingDays = countMatchingDays(rule, startDateObj, endDateObj);
      if (matchingDays === 0) continue;

      let delta = 0;
      if (rule.percentageDelta !== null) {
        delta += percentageCents(dailyBaseCents * matchingDays, rule.percentageDelta);
      }
      if (rule.flatDeltaCents !== null) {
        delta += rule.flatDeltaCents * matchingDays;
      }
      if (delta === 0) continue;

      if (rule.ruleType === 'SEASONAL') {
        seasonalAdjustmentCents += delta;
      } else {
        weekendAdjustmentCents += delta;
      }
      appliedRules.push({
        ruleId: rule.id,
        name: rule.name,
        ruleType: rule.ruleType,
        amountCents: delta,
        description: `${matchingDays} matching day(s)`
      });
    } else if (rule.ruleType === 'DURATION_DISCOUNT' || rule.ruleType === 'CUSTOM_DISCOUNT') {
      // Custom discount applies only if notes/name matches authorized discountCode when provided, or has no code requirement
      if (rule.ruleType === 'CUSTOM_DISCOUNT') {
        if (!input.discountCode) continue;
        if (rule.name.toUpperCase() !== input.discountCode.trim().toUpperCase()) continue;
      }
      // Check date window if specified
      if (rule.startDate && endDateObj <= rule.startDate) continue;
      if (rule.endDate && startDateObj > rule.endDate) continue;

      let disc = 0;
      if (rule.percentageDelta !== null) {
        disc += percentageCents(baseRateCents, new Prisma.Decimal(rule.percentageDelta).abs());
      }
      if (rule.flatDeltaCents !== null) {
        disc += Math.abs(rule.flatDeltaCents);
      }
      if (disc > 0) {
        discountCents += disc;
        if (rule.ruleType === 'CUSTOM_DISCOUNT') {
          matchedCustomDiscountCode = true;
        }
        appliedRules.push({
          ruleId: rule.id,
          name: rule.name,
          ruleType: rule.ruleType,
          amountCents: -disc,
          description: rule.notes || 'Authorized charter discount'
        });
      }
    } else if (rule.ruleType === 'GUEST_SURCHARGE') {
      let sur = 0;
      if (rule.percentageDelta !== null) {
        sur += percentageCents(baseRateCents, rule.percentageDelta);
      }
      if (rule.flatDeltaCents !== null) {
        sur += rule.flatDeltaCents;
      }
      if (sur !== 0) {
        guestSurchargeCents += sur;
        appliedRules.push({
          ruleId: rule.id,
          name: rule.name,
          ruleType: rule.ruleType,
          amountCents: sur,
          description: `Party of ${totalGuests} guests`
        });
      }
    }
  }

  if (
    options.strictDiscountValidation &&
    input.discountCode &&
    input.discountCode.trim().length > 0 &&
    !matchedCustomDiscountCode
  ) {
    throw new BadRequestError(
      `Discount code '${input.discountCode.trim()}' is invalid, expired, or not eligible for this charter selection.`
    );
  }

  // Optional Additional Services
  const requestedServiceIds = [...new Set(input.serviceIds ?? [])];
  let servicesList: AdditionalService[] = [];
  if (requestedServiceIds.length > 0) {
    servicesList = await prisma.additionalService.findMany({
      where: {
        id: { in: requestedServiceIds },
        isActive: true
      }
    });
    if (servicesList.length !== requestedServiceIds.length) {
      throw new BadRequestError('One or more selected additional services are unavailable.');
    }
  }

  let extrasCents = 0;
  const services: ServiceLineItem[] = servicesList.map((svc) => {
    let quantity = 1;
    if (svc.pricingUnit === 'PER_DAY') quantity = durationDays;
    else if (svc.pricingUnit === 'PER_GUEST') quantity = totalGuests;
    const totalCents = svc.priceCents * quantity;
    extrasCents += totalCents;
    return {
      serviceId: svc.id,
      slug: svc.slug,
      name: svc.name,
      pricingUnit: svc.pricingUnit,
      quantity,
      unitPriceCents: svc.priceCents,
      totalCents
    };
  });

  const preTaxSubtotal = Math.max(
    0,
    baseRateCents + seasonalAdjustmentCents + weekendAdjustmentCents + guestSurchargeCents + extrasCents - discountCents
  );

  // Apply TAX_FEE rules on pre-tax subtotal (if configured active)
  for (const rule of rules) {
    if (rule.ruleType !== 'TAX_FEE') continue;
    if (rule.minDays !== null && durationDays < rule.minDays) continue;
    if (rule.maxDays !== null && durationDays > rule.maxDays) continue;
    if (rule.minGuests !== null && totalGuests < rule.minGuests) continue;
    if (countMatchingDays(rule, startDateObj, endDateObj) === 0) continue;
    let fee = 0;
    if (rule.percentageDelta !== null) {
      fee += percentageCents(preTaxSubtotal, rule.percentageDelta);
    }
    if (rule.flatDeltaCents !== null) {
      fee += rule.flatDeltaCents;
    }
    if (fee > 0) {
      taxCents += fee;
      appliedRules.push({
        ruleId: rule.id,
        name: rule.name,
        ruleType: rule.ruleType,
        amountCents: fee,
        description: rule.notes || 'Applicable charter tax / fee'
      });
    }
  }

  const totalCents = baseRateCents === 0 ? 0 : preTaxSubtotal + taxCents;

  return {
    yachtId: yacht.id,
    yachtSlug: yacht.slug,
    yachtName: yacht.name,
    startDate: formatCalendarDate(startDateObj),
    endDate: formatCalendarDate(endDateObj),
    durationDays,
    adults,
    children,
    totalGuests,
    charterStyle: input.charterStyle,
    pricingStatus,
    pricingStatusReason: reasons.length > 0 ? reasons.join(' ') : null,
    currency: 'USD',
    baseRateCents,
    rateBasisLabel,
    seasonalAdjustmentCents,
    weekendAdjustmentCents,
    guestSurchargeCents,
    extrasCents,
    discountCents,
    taxCents,
    totalCents,
    appliedRules,
    services,
    disclaimer:
      'Estimates are in USD for charter planning. Final fuel, discretionary crew gratuity, dockage, provisions, and taxes are confirmed by the operator prior to reservation confirmation.'
  };
}
