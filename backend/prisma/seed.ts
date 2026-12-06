import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { unzipSync, strFromU8 } from 'fflate';
import { PrismaClient, type AdminRoleName } from '@prisma/client';

const DEFAULT_REPO_XLSX = fileURLToPath(
  new URL('../../data/Beast_Yatch_Charter_Pricing.xlsx', import.meta.url)
);
const DEFAULT_REPO_VESSELS = fileURLToPath(
  new URL('../../frontend/src/data/vessels.json', import.meta.url)
);

const FEATURED_SLUGS = new Set([
  'azimut-s7',
  'sunseeker-manhattan-68',
  'princess-y72',
  'lagoon-60',
  'axopar-29-sun-top',
  'beneteau-grand-trawler-63'
]);

const PERMISSIONS: Array<{ code: string; description: string }> = [
  { code: 'yachts:read', description: 'View yacht inventory including hidden/archived listings' },
  { code: 'yachts:write', description: 'Create, edit, archive yachts and upload gallery images' },
  { code: 'bookings:read', description: 'View booking enquiries and reservation details' },
  { code: 'bookings:manage', description: 'Approve, reject, confirm, cancel bookings and edit notes' },
  { code: 'payments:refund', description: 'Issue full or partial Stripe refunds and reconcile payments' },
  { code: 'customers:read', description: 'View customer profiles and charter history' },
  { code: 'customers:write', description: 'Update customer status and administrative notes' },
  { code: 'pricing:read', description: 'View pricing rules and additional services' },
  { code: 'pricing:write', description: 'Configure pricing rules and additional services' },
  { code: 'availability:read', description: 'View availability calendars and maintenance blocks' },
  { code: 'availability:write', description: 'Manage availability blocks and maintenance periods' },
  { code: 'audit:read', description: 'Inspect security and administrative audit logs' },
  { code: 'users:manage', description: 'Create and manage administrator accounts and roles' }
];

const ROLE_GRANTS: Record<AdminRoleName, string[]> = {
  SUPER_ADMIN: PERMISSIONS.map((p) => p.code),
  MANAGER: PERMISSIONS.filter((p) => p.code !== 'users:manage').map((p) => p.code),
  OPERATOR: [
    'yachts:read',
    'bookings:read',
    'bookings:manage',
    'customers:read',
    'customers:write',
    'pricing:read',
    'availability:read',
    'availability:write'
  ]
};

function toSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

interface WorkbookVesselPricing {
  model: string;
  category: string;
  baseBerths: number;
  maxBerths: number;
  dayHireEst: number | null;
  overnightHireEst: number | null;
  published3DayBase: number | null;
  familyOvernightFit: string | null;
  sixGuestOvernightFit: string | null;
}

function parseExcelPricing(xlsxBytes: Uint8Array): Map<string, WorkbookVesselPricing> {
  const files = unzipSync(xlsxBytes);
  const sharedStrings: string[] = [];

  if (files['xl/sharedStrings.xml']) {
    const ssXml = strFromU8(files['xl/sharedStrings.xml']);
    const siMatches = ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g);
    for (const si of siMatches) {
      const texts = [...si[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) =>
        decodeXmlEntities(m[1])
      );
      sharedStrings.push(texts.join(''));
    }
  }

  const sheet1Xml = strFromU8(files['xl/worksheets/sheet1.xml']);
  const rows = [...sheet1Xml.matchAll(/<row\b[^>]*r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g)];
  const map = new Map<string, WorkbookVesselPricing>();

  for (const r of rows) {
    const rowNum = Number(r[1]);
    if (rowNum < 10) continue;

    const cells: Record<string, string> = {};
    for (const c of r[2].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = c[1];
      const inner = c[2];
      const refMatch = attrs.match(/\br="([A-Z]+)\d+"/);
      if (!refMatch) continue;
      const col = refMatch[1];
      const typeMatch = attrs.match(/\bt="([^"]+)"/);
      const isStr = inner.match(/<is>[\s\S]*?<t[^>]*>([\s\S]*?)<\/t>[\s\S]*?<\/is>/);
      const vMatch = inner.match(/<v>([\s\S]*?)<\/v>/);

      let val = '';
      if (isStr) {
        val = decodeXmlEntities(isStr[1]);
      } else if (vMatch) {
        val = vMatch[1];
        if (typeMatch?.[1] === 's' && val !== '') {
          val = sharedStrings[Number(val)] ?? '';
        }
      }
      cells[col] = val.trim();
    }

    const model = cells.A;
    if (!model) continue;

    const parseOptionalInt = (v?: string): number | null => {
      if (!v || v === '—' || v === '-') return null;
      const num = Math.round(Number(v));
      return Number.isFinite(num) && num > 0 ? num : null;
    };

    map.set(model, {
      model,
      category: cells.B || 'Motor Yachts',
      baseBerths: Number(cells.C || 0) || 0,
      maxBerths: Number(cells.D || 0) || 0,
      dayHireEst: parseOptionalInt(cells.E),
      overnightHireEst: parseOptionalInt(cells.H),
      familyOvernightFit: cells.K || null,
      sixGuestOvernightFit: cells.L || null,
      published3DayBase: parseOptionalInt(cells.M)
    });
  }

  return map;
}

export async function seedDatabase(
  prisma: PrismaClient,
  paths = {
    xlsxPath: existsSync(DEFAULT_REPO_XLSX)
      ? DEFAULT_REPO_XLSX
      : '/opt/applications/yatchbeast/Beast_Yatch_Charter_Pricing.xlsx',
    vesselsJsonPath: existsSync(DEFAULT_REPO_VESSELS)
      ? DEFAULT_REPO_VESSELS
      : '/srv/app-data/yatchbeast/frontend-source/src/data/vessels.json'
  }
): Promise<{ yachtsSeeded: number; destinationsSeeded: number; servicesSeeded: number }> {
  // 1. Seed Roles & Permissions
  for (const perm of PERMISSIONS) {
    await prisma.permission.upsert({
      where: { code: perm.code },
      update: { description: perm.description },
      create: perm
    });
  }

  const allPerms = await prisma.permission.findMany();
  const permByCode = new Map(allPerms.map((p) => [p.code, p.id]));

  const roleDefs: Array<{ name: AdminRoleName; description: string }> = [
    { name: 'SUPER_ADMIN', description: 'Full administrative control including user management' },
    { name: 'MANAGER', description: 'Fleet, pricing, availability, customer, and booking management' },
    { name: 'OPERATOR', description: 'Charter booking operations, customer support, and calendar management' }
  ];

  for (const rDef of roleDefs) {
    const role = await prisma.role.upsert({
      where: { name: rDef.name },
      update: { description: rDef.description },
      create: rDef
    });

    const codes = ROLE_GRANTS[rDef.name];
    for (const code of codes) {
      const permissionId = permByCode.get(code);
      if (!permissionId) continue;
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: role.id, permissionId } },
        update: {},
        create: { roleId: role.id, permissionId }
      });
    }
  }

  // 2. Seed Destinations
  const destinationSeeds = [
    {
      slug: 'miami',
      name: 'Miami, FL',
      displayName: 'Miami, Florida',
      waterfrontFocus: 'Biscayne Bay & Dinner Key / Coconut Grove',
      description:
        'Tailored for luxury vacations, private yacht parties, milestone birthdays, and holiday celebrations with sunset anchorages across Biscayne Bay.',
      sortOrder: 1,
      sampleItinerary: [
        { day: 1, title: 'Arrival & Coconut Grove', summary: 'Welcome aboard near Dinner Key with a sunset cruise past Vizcaya.' },
        { day: 2, title: 'Biscayne Bay & Sandbar', summary: 'Cruise to Key Biscayne, Cape Florida Lighthouse, and Nixon Beach sandbar.' },
        { day: 3, title: 'Waterfront Dining & Return', summary: 'Morning cruise along Miami River skyline and dockside brunch.' }
      ]
    },
    {
      slug: 'fort-lauderdale',
      name: 'Fort Lauderdale, FL',
      displayName: 'Fort Lauderdale, Florida',
      waterfrontFocus: 'The New River & Las Olas Waterfront',
      description:
        'The yachting capital of the Americas, ideal for luxury yacht vacations, private Intracoastal cruises, and high-end coastal escapes.',
      sortOrder: 2,
      sampleItinerary: [
        { day: 1, title: 'Las Olas & Riverwalk', summary: 'Embark along the New River cruising past Millionaires Row.' },
        { day: 2, title: 'Ocean Passage & Coastal Anchorage', summary: 'Transit Port Everglades into calm Atlantic coastal waters.' },
        { day: 3, title: 'Intracoastal Relaxation', summary: 'Cruise north past Hugh Taylor Birch State Park with onboard lunch.' }
      ]
    },
    {
      slug: 'west-palm-beach',
      name: 'West Palm Beach, FL',
      displayName: 'West Palm Beach, Florida',
      waterfrontFocus: 'Downtown Waterfront near Clematis Street',
      description:
        'Tranquil Lake Worth Lagoon waters, Peanut Island sandbars, and relaxed family getaways near Clematis Street.',
      sortOrder: 3,
      sampleItinerary: [
        { day: 1, title: 'Clematis Street Waterfront Arrival', summary: 'Board downtown and cruise Lake Worth Lagoon.' },
        { day: 2, title: 'Peanut Island & Snorkeling', summary: 'Full day snorkeling, paddleboarding, and shaded deck dining.' },
        { day: 3, title: 'Jupiter Sound & Farewell', summary: 'Scenic morning cruise toward Jupiter Inlet and return ashore.' }
      ]
    }
  ];

  const destRecords = [];
  for (const dest of destinationSeeds) {
    const rec = await prisma.destination.upsert({
      where: { slug: dest.slug },
      update: {
        name: dest.name,
        displayName: dest.displayName,
        waterfrontFocus: dest.waterfrontFocus,
        description: dest.description,
        sampleItinerary: dest.sampleItinerary,
        sortOrder: dest.sortOrder,
        isActive: true
      },
      create: dest
    });
    destRecords.push(rec);
  }

  // 3. Parse Excel Workbook + vessels.json
  const [xlsxBuf, vesselsRaw] = await Promise.all([
    fs.readFile(paths.xlsxPath),
    fs.readFile(paths.vesselsJsonPath, 'utf8')
  ]);
  const workbookPricing = parseExcelPricing(new Uint8Array(xlsxBuf));
  const vesselsJson: Array<any> = JSON.parse(vesselsRaw);

  // 4. Seed Categories & Amenities
  const uniqueCategories = [...new Set(vesselsJson.map((v) => String(v.category)))].sort();
  const categoryMap = new Map<string, string>();
  for (let i = 0; i < uniqueCategories.length; i++) {
    const catName = uniqueCategories[i];
    const catSlug = toSlug(catName);
    const cat = await prisma.yachtCategory.upsert({
      where: { slug: catSlug },
      update: { name: catName, sortOrder: i + 1 },
      create: { slug: catSlug, name: catName, sortOrder: i + 1 }
    });
    categoryMap.set(catName, cat.id);
  }

  const allFeatures = new Set<string>();
  for (const v of vesselsJson) {
    for (const f of v.features ?? []) {
      allFeatures.add(String(f));
    }
  }
  const amenityMap = new Map<string, string>();
  for (const feat of [...allFeatures].sort()) {
    const slug = toSlug(feat);
    const am = await prisma.amenity.upsert({
      where: { slug },
      update: { name: feat },
      create: { slug, name: feat, category: 'Vessel Feature' }
    });
    amenityMap.set(feat, am.id);
  }

  // 5. Seed all 50 Yachts, Gallery Images, Amenities & Destinations
  const defaultCaptions = [
    'Exterior Profile (Starboard Elevation)',
    'Deck & Cockpit Area',
    'Interior & Berth Accommodations'
  ];

  for (let idx = 0; idx < vesselsJson.length; idx++) {
    const v = vesselsJson[idx];
    const excelRow = workbookPricing.get(v.name);
    const categoryName = excelRow?.category ?? v.category;
    const categoryId = categoryMap.get(categoryName)!;
    const builder = String(v.name).split(' ')[0] || null;

    const yacht = await prisma.yacht.upsert({
      where: { slug: v.slug },
      update: {
        name: v.name,
        categoryId,
        description: v.description,
        berthNotes: v.berthNotes || null,
        baseBerths: excelRow?.baseBerths ?? v.baseBerths ?? 2,
        maxBerths: excelRow?.maxBerths ?? v.maxBerths ?? 2,
        dayHireEst: excelRow ? excelRow.dayHireEst : v.dayHireEst ?? null,
        overnightHireEst: excelRow ? excelRow.overnightHireEst : v.overnightHireEst ?? null,
        published3DayBase: excelRow ? excelRow.published3DayBase : v.published3DayBase ?? null,
        minCharterDays: 3,
        builder,
        features: v.features ?? [],
        specUrl: v.specUrl || null,
        additionalSpecUrl: v.additionalSpecUrl || null,
        dayQuoteIds: v.dayQuoteIds || null,
        overnightQuoteIds: v.overnightQuoteIds || null,
        marketBenchmark: v.marketBenchmark || null,
        familyOvernightFit: excelRow?.familyOvernightFit ?? v.familyOvernightFit ?? null,
        sixGuestOvernightFit: excelRow?.sixGuestOvernightFit ?? v.sixGuestOvernightFit ?? null,
        isFeatured: FEATURED_SLUGS.has(v.slug),
        sortOrder: idx + 1
      },
      create: {
        slug: v.slug,
        name: v.name,
        categoryId,
        description: v.description,
        berthNotes: v.berthNotes || null,
        baseBerths: excelRow?.baseBerths ?? v.baseBerths ?? 2,
        maxBerths: excelRow?.maxBerths ?? v.maxBerths ?? 2,
        dayHireEst: excelRow ? excelRow.dayHireEst : v.dayHireEst ?? null,
        overnightHireEst: excelRow ? excelRow.overnightHireEst : v.overnightHireEst ?? null,
        published3DayBase: excelRow ? excelRow.published3DayBase : v.published3DayBase ?? null,
        minCharterDays: 3,
        builder,
        features: v.features ?? [],
        specUrl: v.specUrl || null,
        additionalSpecUrl: v.additionalSpecUrl || null,
        dayQuoteIds: v.dayQuoteIds || null,
        overnightQuoteIds: v.overnightQuoteIds || null,
        marketBenchmark: v.marketBenchmark || null,
        familyOvernightFit: excelRow?.familyOvernightFit ?? v.familyOvernightFit ?? null,
        sixGuestOvernightFit: excelRow?.sixGuestOvernightFit ?? v.sixGuestOvernightFit ?? null,
        isFeatured: FEATURED_SLUGS.has(v.slug),
        isVisible: true,
        isArchived: false,
        sortOrder: idx + 1
      }
    });

    // Ensure catalog images exist if none seeded yet for this yacht
    const existingImages = await prisma.yachtImage.count({ where: { yachtId: yacht.id } });
    if (existingImages === 0) {
      const imgs: string[] =
        Array.isArray(v.images) && v.images.length > 0
          ? v.images
          : [`/catalog/${v.slug}/1.webp`, `/catalog/${v.slug}/2.webp`, `/catalog/${v.slug}/3.webp`];
      await prisma.yachtImage.createMany({
        data: imgs.map((url, i) => ({
          yachtId: yacht.id,
          url,
          caption: defaultCaptions[i] ?? `Photo ${i + 1}`,
          altText: `${v.name} - ${defaultCaptions[i] ?? `View ${i + 1}`}`,
          sortOrder: i,
          isPrimary: i === 0,
          mimeType: 'image/webp',
          sourceStatus: 'Catalog reference asset'
        }))
      });
    }

    // Link amenities
    for (const feat of v.features ?? []) {
      const amenityId = amenityMap.get(feat);
      if (!amenityId) continue;
      await prisma.yachtAmenity.upsert({
        where: { yachtId_amenityId: { yachtId: yacht.id, amenityId } },
        update: {},
        create: { yachtId: yacht.id, amenityId }
      });
    }

    // Link all 3 South Florida planning areas
    for (const dest of destRecords) {
      await prisma.yachtDestination.upsert({
        where: { yachtId_destinationId: { yachtId: yacht.id, destinationId: dest.id } },
        update: {},
        create: {
          yachtId: yacht.id,
          destinationId: dest.id,
          isHomePort: dest.slug === 'fort-lauderdale'
        }
      });
    }
  }

  // 6. Seed Optional Additional Services (never auto-added; only applied when guest selects them)
  const servicesSeed = [
    {
      slug: 'private-chef-provisioning',
      name: 'Private Yacht Chef & Galley Service',
      description: 'Dedicated culinary chef preparing bespoke multi-course meals aboard (provisions billed at cost).',
      priceCents: 95000,
      pricingUnit: 'PER_DAY' as const,
      sortOrder: 1
    },
    {
      slug: 'seabob-water-toys-pack',
      name: 'Seabob & Water Sports Toy Suite',
      description: 'Dual Seabob underwater scooters, paddleboards, and floating island lounge.',
      priceCents: 65000,
      pricingUnit: 'PER_DAY' as const,
      sortOrder: 2
    },
    {
      slug: 'celebration-champagne-styling',
      name: 'Milestone Celebration & Champagne Welcome',
      description: 'Bespoke floral table styling, chilled vintage welcome package, and custom occasion setup.',
      priceCents: 120000,
      pricingUnit: 'FLAT' as const,
      sortOrder: 3
    },
    {
      slug: 'executive-shore-transfer',
      name: 'Private Chauffeur Marina Transfer',
      description: 'Round-trip luxury SUV transfer between South Florida airports/residences and departure dock.',
      priceCents: 45000,
      pricingUnit: 'FLAT' as const,
      sortOrder: 4
    }
  ];

  for (const svc of servicesSeed) {
    await prisma.additionalService.upsert({
      where: { slug: svc.slug },
      update: {
        name: svc.name,
        description: svc.description,
        priceCents: svc.priceCents,
        pricingUnit: svc.pricingUnit,
        sortOrder: svc.sortOrder
      },
      create: svc
    });
  }

  // 7. Seed core application settings
  await prisma.appSetting.upsert({
    where: { key: 'charter_policy' },
    update: {},
    create: {
      key: 'charter_policy',
      value: {
        minCharterDays: 3,
        timezone: 'America/New_York',
        currency: 'USD',
        provisionalDayGuestLimit: 6
      },
      description: 'Core South Florida charter policy settings'
    }
  });

  return {
    yachtsSeeded: vesselsJson.length,
    destinationsSeeded: destRecords.length,
    servicesSeeded: servicesSeed.length
  };
}

// Allow direct CLI execution via `npm run seed`
if (import.meta.url === `file://${process.argv[1]}`) {
  const prisma = new PrismaClient();
  seedDatabase(prisma)
    .then((res) => {
      console.log(
        `Seed complete: ${res.yachtsSeeded} yachts, ${res.destinationsSeeded} destinations, ${res.servicesSeeded} services.`
      );
      return prisma.$disconnect();
    })
    .catch(async (err) => {
      console.error('Seed failed:', err instanceof Error ? err.message : err);
      await prisma.$disconnect();
      process.exit(1);
    });
}
