export interface VesselData {
  slug: string;
  name: string;
  category: string;
  baseBerths: number;
  maxBerths: number;
  maxDayGuests?: number | null;
  dayHireEst: number | null;
  overnightHireEst: number | null;
  published3DayBase: number | null;
  berthNotes?: string;
}

export interface TripPlan {
  id: string;
  vesselSlug: string;
  vesselName: string;
  category: string;
  destination: string;
  startDate: string; // YYYY-MM-DD
  endDate: string;   // YYYY-MM-DD
  departureTime?: string; // HH:MM
  returnTime?: string;    // HH:MM
  serviceIds?: string[];
  durationDays: number;
  adults: number;
  children: number;
  totalGuests: number;
  charterStyle: 'day' | 'overnight';
  estimatedTotal: number | null;
  status: 'estimated' | 'quote';
  statusReason?: string;
  savedAt: string;
}

const STORAGE_KEY = 'beast_yatch_cart_v1';

/**
 * Returns today's date string in America/New_York timezone (YYYY-MM-DD)
 */
export function getSouthFloridaToday(): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  return formatter.format(new Date());
}

/**
 * Calculates duration in integer calendar days between start and end (YYYY-MM-DD)
 */
export function calculateCalendarDays(startDateStr: string, endDateStr: string): number {
  const parseDay = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
    const date = new Date(value + 'T00:00:00.000Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
      ? date.getTime()
      : NaN;
  };
  const days = (parseDay(endDateStr) - parseDay(startDateStr)) / 86_400_000;
  return Number.isFinite(days) ? Math.round(days) : 0;
}

export interface ValidationResult {
  valid: boolean;
  error?: string;
  durationDays: number;
  totalGuests: number;
  status: 'estimated' | 'quote';
  statusReason?: string;
  estimatedTotal: number | null;
}

/**
 * Validates a proposed trip plan against all rules
 */
export function validateTripPlan(
  vessel: VesselData,
  destination: string,
  startDateStr: string,
  endDateStr: string,
  adults: number,
  children: number,
  charterStyle: 'day' | 'overnight'
): ValidationResult {
  if (!destination) {
    return { valid: false, error: 'Please select a South Florida planning area.', durationDays: 0, totalGuests: 0, status: 'quote', estimatedTotal: null };
  }
  
  if (!startDateStr || !endDateStr) {
    return { valid: false, error: 'Please choose both start and end charter dates.', durationDays: 0, totalGuests: 0, status: 'quote', estimatedTotal: null };
  }
  
  const todayStr = getSouthFloridaToday();
  if (startDateStr < todayStr) {
    return { valid: false, error: 'Start date cannot be in the past (South Florida calendar).', durationDays: 0, totalGuests: 0, status: 'quote', estimatedTotal: null };
  }
  
  const days = calculateCalendarDays(startDateStr, endDateStr);
  if (days <= 0) {
    return { valid: false, error: 'End date must be after start date.', durationDays: days, totalGuests: 0, status: 'quote', estimatedTotal: null };
  }
  
  if (days < 3) {
    return { valid: false, error: 'Minimum charter duration is 3 calendar days.', durationDays: days, totalGuests: 0, status: 'quote', estimatedTotal: null };
  }
  
  const totalGuests = (Number(adults) || 0) + (Number(children) || 0);
  if (
    !Number.isInteger(adults) ||
    adults < 1 ||
    adults > 50 ||
    !Number.isInteger(children) ||
    children < 0 ||
    children > 30
  ) {
    return {
      valid: false,
      error: 'Please select 1–50 adults and 0–30 children.',
      durationDays: days,
      totalGuests,
      status: 'quote',
      estimatedTotal: null
    };
  }
  
  let status: 'estimated' | 'quote' = 'estimated';
  let statusReason: string | undefined = undefined;
  let estimatedTotal: number | null = null;
  
  if (charterStyle === 'overnight') {
    // Check if model has overnight rate or supports overnight
    if (!vessel.overnightHireEst && !vessel.published3DayBase) {
      return {
        valid: false,
        error: `${vessel.name} is configured for day hire only. Please select Day Hire.`,
        durationDays: days,
        totalGuests,
        status: 'quote',
        estimatedTotal: null
      };
    }
    
    if (vessel.maxBerths > 0 && totalGuests > vessel.maxBerths) {
      return {
        valid: false,
        error: `Party size of ${totalGuests} exceeds the maximum layout berths (${vessel.maxBerths}) for ${vessel.name}. Select day hire or a larger yacht.`,
        durationDays: days,
        totalGuests,
        status: 'quote',
        estimatedTotal: null
      };
    }
    
    if (vessel.baseBerths > 0 && totalGuests > vessel.baseBerths) {
      statusReason = `Includes convertible berth layout for ${totalGuests} overnight guests (${vessel.baseBerths} standard, up to ${vessel.maxBerths} max berths).`;
    }
    
    // Check rate
    if (vessel.published3DayBase && days === 3) {
      estimatedTotal = vessel.published3DayBase;
    } else if (vessel.overnightHireEst) {
      estimatedTotal = days * vessel.overnightHireEst;
    } else {
      status = 'quote';
      statusReason = 'Overnight rate is not configured for instant checkout on this vessel.';
    }
  } else {
    // Day hire: enforce strict hull / USCG 12-guest limit
    const maxDayCapacity =
      vessel.maxDayGuests !== null && vessel.maxDayGuests !== undefined
        ? vessel.maxDayGuests
        : Math.max(12, vessel.maxBerths || 0);

    if (totalGuests > maxDayCapacity) {
      return {
        valid: false,
        error: `Party size of ${totalGuests} exceeds maximum day charter capacity (${maxDayCapacity} guests) for ${vessel.name}.`,
        durationDays: days,
        totalGuests,
        status: 'quote',
        estimatedTotal: null
      };
    }

    if (!vessel.dayHireEst) {
      status = 'quote';
      statusReason = 'Day charter rate is not configured for instant checkout on this vessel.';
    } else {
      estimatedTotal = days * vessel.dayHireEst;
    }

    if (totalGuests > 6 && status === 'estimated') {
      statusReason = `Whole-vessel day rate verified for ${totalGuests} guests (within ${maxDayCapacity}-guest capacity limit).`;
    }
  }
  
  return {
    valid: true,
    durationDays: days,
    totalGuests,
    status,
    statusReason,
    estimatedTotal
  };
}

// LocalStorage helpers
export function getSavedTrips(): TripPlan[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (t) => t && typeof t.id === 'string' && typeof t.vesselSlug === 'string'
      );
    }
  } catch (err) {
    console.error('Failed to parse saved trips:', err);
  }
  return [];
}

export function saveTrip(trip: Omit<TripPlan, 'id' | 'savedAt'>): TripPlan {
  const trips = getSavedTrips();
  const existing = trips.find(
    (t) =>
      t.vesselSlug === trip.vesselSlug &&
      t.destination === trip.destination &&
      t.startDate === trip.startDate &&
      t.endDate === trip.endDate &&
      (t.departureTime || '09:00') === (trip.departureTime || '09:00') &&
      (t.returnTime || '17:00') === (trip.returnTime || '17:00') &&
      t.adults === trip.adults &&
      t.children === trip.children &&
      t.charterStyle === trip.charterStyle &&
      JSON.stringify([...(t.serviceIds || [])].sort()) ===
        JSON.stringify([...(trip.serviceIds || [])].sort())
  );
  if (existing) return existing;

  const newTrip: TripPlan = {
    ...trip,
    id: 'trip_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
    savedAt: new Date().toISOString()
  };
  trips.push(newTrip);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(trips));
    window.dispatchEvent(new CustomEvent('cart-updated', { detail: { count: trips.length } }));
  } catch {
    throw new Error('Your trip could not be saved. Allow browser storage and try again.');
  }
  return newTrip;
}

export function updateSavedTrip(id: string, updates: Partial<TripPlan>): boolean {
  const trips = getSavedTrips();
  const idx = trips.findIndex(t => t.id === id);
  if (idx === -1) return false;
  trips[idx] = { ...trips[idx], ...updates };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(trips));
    window.dispatchEvent(new CustomEvent('cart-updated', { detail: { count: trips.length } }));
    return true;
  } catch (err) {
    console.error('Failed to update trip:', err);
    return false;
  }
}

export function removeSavedTrip(id: string): boolean {
  let trips = getSavedTrips();
  const initialLen = trips.length;
  trips = trips.filter(t => t.id !== id);
  if (trips.length === initialLen) return false;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(trips));
    window.dispatchEvent(new CustomEvent('cart-updated', { detail: { count: trips.length } }));
    return true;
  } catch (err) {
    console.error('Failed to remove trip:', err);
    return false;
  }
}

/**
 * Removes only the confirmed/purchased cart item IDs, leaving any unpurchased trips intact.
 */
export function removePurchasedTripsByIds(cartItemIds: string[]): number {
  if (typeof window === 'undefined' || !Array.isArray(cartItemIds) || cartItemIds.length === 0) {
    return 0;
  }
  const removeSet = new Set(cartItemIds);
  const trips = getSavedTrips();
  const remaining = trips.filter((t) => !removeSet.has(t.id));
  const removedCount = trips.length - remaining.length;
  if (removedCount > 0) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(remaining));
      window.dispatchEvent(
        new CustomEvent('cart-updated', { detail: { count: remaining.length } })
      );
    } catch {
      return 0;
    }
  }
  return removedCount;
}

export function getCartCount(): number {
  return getSavedTrips().length;
}
