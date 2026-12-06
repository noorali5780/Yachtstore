export interface ApiErrorShape {
  code: string;
  message: string;
  details?: unknown;
}

const CSRF_STORAGE_KEY = 'yb_admin_csrf_v1';

export function getStoredCsrfToken(): string {
  if (typeof window === 'undefined') return '';
  try {
    return sessionStorage.getItem(CSRF_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function setStoredCsrfToken(token: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (token) sessionStorage.setItem(CSRF_STORAGE_KEY, token);
    else sessionStorage.removeItem(CSRF_STORAGE_KEY);
  } catch {}
}

export async function apiFetch<T>(
  path: string,
  init: RequestInit & { csrf?: boolean } = {}
): Promise<T> {
  const headers = new Headers(init.headers || {});
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (init.csrf) {
    let token = getStoredCsrfToken();
    if (!token && typeof window !== 'undefined') {
      try {
        const csrfRes = await fetch('/api/v1/auth/csrf', { credentials: 'include' });
        if (csrfRes.ok) {
          const csrfJson = await csrfRes.json().catch(() => null);
          if (csrfJson?.data?.csrfToken) {
            token = csrfJson.data.csrfToken;
            setStoredCsrfToken(token);
          }
        }
      } catch {}
    }
    if (token) headers.set('x-csrf-token', token);
  }

  const res = await fetch(path, {
    ...init,
    headers,
    credentials: 'include'
  });

  let payload: any = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const errMsg =
      payload?.error?.message || `Request failed with status ${res.status}`;
    const err = new Error(errMsg) as Error & { status?: number; details?: unknown };
    err.status = res.status;
    err.details = payload?.error?.details;
    throw err;
  }

  return payload?.data as T;
}

export interface ApiPricingQuote {
  yachtId: string;
  yachtSlug: string;
  yachtName: string;
  startDate: string;
  endDate: string;
  durationDays: number;
  adults: number;
  children: number;
  totalGuests: number;
  charterStyle: 'DAY' | 'OVERNIGHT';
  pricingStatus: 'ESTIMATED' | 'QUOTE_REQUIRED';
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
  services: Array<{
    serviceId: string;
    slug: string;
    name: string;
    pricingUnit: string;
    quantity: number;
    unitPriceCents: number;
    totalCents: number;
  }>;
  disclaimer: string;
}

export interface ApiAvailabilityResult {
  yachtId: string;
  yachtSlug: string;
  yachtName: string;
  startDate: string;
  endDate: string;
  durationDays: number;
  available: boolean;
  conflicts: Array<{
    type: string;
    startDate: string;
    endDate: string;
    reason: string;
  }>;
}

export interface ApiServiceOption {
  id: string;
  slug: string;
  name: string;
  description: string;
  priceCents: number;
  pricingUnit: 'FLAT' | 'PER_DAY' | 'PER_GUEST';
}

export async function fetchPricingQuote(params: {
  yacht: string;
  startDate: string;
  endDate: string;
  adults: number;
  children: number;
  charterStyle: 'day' | 'overnight' | 'DAY' | 'OVERNIGHT';
  serviceIds?: string[];
  discountCode?: string;
}): Promise<ApiPricingQuote> {
  return apiFetch<ApiPricingQuote>('/api/v1/pricing/quote', {
    method: 'POST',
    body: JSON.stringify({
      yacht: params.yacht,
      startDate: params.startDate,
      endDate: params.endDate,
      adults: params.adults,
      children: params.children,
      charterStyle: params.charterStyle.toUpperCase(),
      serviceIds: params.serviceIds ?? [],
      discountCode: params.discountCode || undefined
    })
  });
}

export async function fetchAvailabilityCheck(params: {
  yacht: string;
  startDate: string;
  endDate: string;
}): Promise<ApiAvailabilityResult> {
  const qs = new URLSearchParams({
    yacht: params.yacht,
    startDate: params.startDate,
    endDate: params.endDate
  });
  return apiFetch<ApiAvailabilityResult>(`/api/v1/availability?${qs.toString()}`);
}

export async function fetchAdditionalServices(): Promise<ApiServiceOption[]> {
  return apiFetch<ApiServiceOption[]>('/api/v1/services');
}

export async function submitBookingEnquiry(payload: {
  yacht: string;
  destination: string;
  startDate: string;
  endDate: string;
  departureTime: string;
  returnTime: string;
  adults: number;
  children: number;
  charterStyle: 'DAY' | 'OVERNIGHT';
  fullName: string;
  email: string;
  phone: string;
  occasion?: string;
  specialRequests?: string;
  serviceIds?: string[];
  idempotencyKey?: string;
}) {
  return apiFetch<{
    id: string;
    referenceCode: string;
    status: string;
    totalCents: number;
    pricingStatus: string;
    pricingStatusReason: string | null;
    message: string;
    yacht: { id: string; name: string; slug: string };
    destination: { id: string; name: string; displayName: string };
    startDate: string;
    endDate: string;
    durationDays: number;
    departureTime: string;
    returnTime: string;
    totalGuests: number;
  }>('/api/v1/bookings', {
    method: 'POST',
    csrf: true,
    body: JSON.stringify(payload)
  });
}

export interface CheckoutCartItemPayload {
  cartItemId?: string;
  yacht: string;
  destination: string;
  startDate: string;
  endDate: string;
  departureTime: string;
  returnTime: string;
  adults: number;
  children: number;
  charterStyle: 'DAY' | 'OVERNIGHT';
}

export interface CheckoutPreviewResponse {
  cartFingerprint: string;
  currency: 'USD';
  checkoutEligible: boolean;
  ineligibleReasons: string[];
  existingBooking?: {
    id: string;
    referenceCode: string;
    status: string;
    paymentStatus: string;
    occasion: string | null;
    specialRequests: string | null;
    lockedPricing: boolean;
  };
  items: Array<{
    cartItemId: string;
    yacht: {
      id: string;
      slug: string;
      name: string;
      category: string;
      builder: string | null;
      lengthFt: number | null;
      cabins: number | null;
      crewCount: number | null;
      baseBerths: number;
      maxBerths: number;
      maxDayGuests: number | null;
      minCharterDays: number;
      berthNotes: string | null;
      primaryImageUrl: string;
    };
    destination: {
      id: string;
      slug: string;
      name: string;
      displayName: string;
      marinaName: string | null;
    };
    startDate: string;
    endDate: string;
    departureTime: string;
    returnTime: string;
    durationDays: number;
    adults: number;
    children: number;
    totalGuests: number;
    charterStyle: 'DAY' | 'OVERNIGHT';
    available: boolean;
    conflicts: Array<{ type: string; startDate: string; endDate: string; reason: string }>;
    eligibleForInstantCheckout: boolean;
    ineligibleReason: string | null;
    quote: ApiPricingQuote & {
      appliedRules?: Array<{
        ruleId: string;
        name: string;
        ruleType: string;
        amountCents: number;
        description: string;
      }>;
    };
  }>;
  totals: {
    baseRateCents: number;
    seasonalAdjustmentCents: number;
    weekendAdjustmentCents: number;
    guestSurchargeCents: number;
    extrasCents: number;
    discountCents: number;
    taxCents: number;
    totalCents: number;
  };
}

export async function fetchCheckoutPreview(payload: {
  bookingId?: string;
  items?: CheckoutCartItemPayload[];
  serviceIds?: string[];
  discountCode?: string;
}): Promise<CheckoutPreviewResponse> {
  return apiFetch<CheckoutPreviewResponse>('/api/v1/checkout/preview', {
    method: 'POST',
    csrf: true,
    body: JSON.stringify(payload)
  });
}

export interface CreateCheckoutSessionResponse {
  checkoutId: string;
  checkoutReference: string;
  checkoutMode?: 'PAYMENT_ELEMENT' | 'HOSTED_CHECKOUT';
  checkoutUrl?: string | null;
  clientSecret: string | null;
  publishableKey: string;
  paymentStatus: string;
  alreadyCompleted: boolean;
  holdExpiresAt: string;
  cartFingerprint: string;
  amountCents: number;
  currency: 'USD';
  bookings: Array<{
    id: string;
    referenceCode: string;
    cartItemId: string | null;
    status: string;
    yacht: { id: string; name: string; slug: string };
    destination: { id: string; name: string; displayName: string };
    startDate: string;
    endDate: string;
    durationDays: number;
    totalGuests: number;
    totalCents: number;
  }>;
  preview: CheckoutPreviewResponse;
}

export async function createCheckoutSession(payload: {
  bookingId?: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  billingDetails: {
    firstName: string;
    lastName: string;
    country: string;
    postalCode: string;
    line1?: string;
    city?: string;
    state?: string;
  };
  items?: CheckoutCartItemPayload[];
  serviceIds?: string[];
  discountCode?: string;
  occasion?: string;
  specialRequests?: string;
  reviewedTotalCents?: number;
  preferHostedCheckout?: boolean;
  termsAccepted: true;
  idempotencyKey?: string;
}): Promise<CreateCheckoutSessionResponse> {
  return apiFetch<CreateCheckoutSessionResponse>('/api/v1/checkout/session', {
    method: 'POST',
    csrf: true,
    body: JSON.stringify(payload)
  });
}

export async function verifyCheckoutPayment(
  checkoutId: string,
  cartFingerprint?: string
): Promise<{
  checkoutId: string;
  checkoutReference: string;
  paymentStatus: string;
  bookingStatus: string;
  confirmed: boolean;
  conflictAutoRefunded: boolean;
  reconciliationRequired: boolean;
  failureMessage: string | null;
  clearCartItemIds: string[];
  confirmationUrl: string;
}> {
  return apiFetch(`/api/v1/checkout/session/${encodeURIComponent(checkoutId)}/verify`, {
    method: 'POST',
    csrf: true,
    body: JSON.stringify(cartFingerprint ? { cartFingerprint } : {})
  });
}

export async function cancelCheckoutSession(checkoutId: string): Promise<{
  cancelled: boolean;
  checkoutReference: string;
}> {
  return apiFetch(`/api/v1/checkout/session/${encodeURIComponent(checkoutId)}/cancel`, {
    method: 'POST',
    csrf: true,
    body: JSON.stringify({})
  });
}

export async function fetchCheckoutConfirmation(
  reference: string,
  sessionId?: string | null
): Promise<any> {
  const qs = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : '';
  return apiFetch(`/api/v1/checkout/confirmation/${encodeURIComponent(reference)}${qs}`);
}
