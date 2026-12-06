import type { FastifyInstance } from 'fastify';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { writeAuditLog } from '../../plugins/auth.js';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const publicListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  category: z.string().trim().optional(),
  search: z.string().trim().max(120).optional(),
  destination: z.string().trim().max(120).optional(),
  minGuests: z.coerce.number().int().min(1).max(100).optional(),
  charterStyle: z.enum(['day', 'overnight', 'DAY', 'OVERNIGHT']).optional(),
  featured: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  sort: z
    .enum(['name_asc', 'name_desc', 'price_asc', 'price_desc', 'berths_desc', 'featured'])
    .default('name_asc')
});

const SAFE_HTTP_URL = z
  .string()
  .url()
  .refine((u) => /^https?:\/\//i.test(u), { message: 'URL must use http or https.' });

const SAFE_LOCAL_ASSET_URL = z
  .string()
  .min(1)
  .max(500)
  .regex(/^\/(uploads|catalog)\/[A-Za-z0-9_./-]+$/, 'Image URL must reference a local /uploads/ or /catalog/ asset.');

const adminCreateYachtSchema = z
  .object({
    slug: z
      .string()
      .trim()
      .min(2)
      .max(120)
      .regex(/^[a-z0-9-]+$/),
    name: z.string().trim().min(2).max(160),
    categorySlugOrId: z.string().trim().min(1),
    description: z.string().trim().min(10).max(10000),
    berthNotes: z.string().max(2000).nullable().optional(),
    baseBerths: z.number().int().min(0).max(50),
    maxBerths: z.number().int().min(0).max(50),
    maxDayGuests: z.number().int().min(1).max(150).nullable().optional(),
    dayHireEst: z.number().int().min(100).max(1_000_000).nullable().optional(),
    overnightHireEst: z.number().int().min(100).max(1_000_000).nullable().optional(),
    published3DayBase: z.number().int().min(100).max(5_000_000).nullable().optional(),
    minCharterDays: z.number().int().min(3).max(60).default(3),
    lengthFt: z.number().min(10).max(500).nullable().optional(),
    builder: z.string().max(120).nullable().optional(),
    cabins: z.number().int().min(0).max(30).nullable().optional(),
    crewCount: z.number().int().min(0).max(50).nullable().optional(),
    features: z.array(z.string().trim().min(1).max(200)).max(30).default([]),
    specUrl: SAFE_HTTP_URL.nullable().optional().or(z.literal('').transform(() => null)),
    additionalSpecUrl: SAFE_HTTP_URL.nullable().optional().or(z.literal('').transform(() => null)),
    marketBenchmark: z.string().max(2000).nullable().optional(),
    familyOvernightFit: z.string().max(120).nullable().optional(),
    sixGuestOvernightFit: z.string().max(120).nullable().optional(),
    isFeatured: z.boolean().default(false),
    isVisible: z.boolean().default(true),
    amenityIds: z.array(z.string().uuid()).optional(),
    destinationIds: z.array(z.string().uuid()).optional(),
    images: z
      .array(
        z
          .object({
            url: SAFE_LOCAL_ASSET_URL,
            caption: z.string().max(250).nullable().optional(),
            altText: z.string().max(250).nullable().optional(),
            sortOrder: z.number().int().min(0).max(100).default(0),
            isPrimary: z.boolean().default(false)
          })
          .strict()
      )
      .optional()
  })
  .strict();

const adminUpdateYachtSchema = adminCreateYachtSchema
  .partial()
  .extend({
    isArchived: z.boolean().optional()
  })
  .strict();

function formatPublicYacht(y: any) {
  return {
    id: y.id,
    slug: y.slug,
    name: y.name,
    category: y.category?.name ?? '',
    categorySlug: y.category?.slug ?? '',
    description: y.description,
    berthNotes: y.berthNotes,
    baseBerths: y.baseBerths,
    maxBerths: y.maxBerths,
    maxDayGuests: y.maxDayGuests,
    dayHireEst: y.dayHireEst,
    overnightHireEst: y.overnightHireEst,
    published3DayBase: y.published3DayBase,
    minCharterDays: y.minCharterDays,
    lengthFt: y.lengthFt !== null && y.lengthFt !== undefined ? Number(y.lengthFt) : null,
    builder: y.builder,
    cabins: y.cabins,
    crewCount: y.crewCount,
    features: y.features ?? [],
    specUrl: y.specUrl,
    additionalSpecUrl: y.additionalSpecUrl,
    familyOvernightFit: y.familyOvernightFit,
    sixGuestOvernightFit: y.sixGuestOvernightFit,
    marketBenchmark: y.marketBenchmark,
    isFeatured: y.isFeatured,
    images: (y.images ?? []).map((img: any) => ({
      id: img.id,
      url: img.url,
      caption: img.caption,
      altText: img.altText,
      sortOrder: img.sortOrder,
      isPrimary: img.isPrimary
    })),
    amenities: (y.amenities ?? []).map((ya: any) => ({
      id: ya.amenity.id,
      slug: ya.amenity.slug,
      name: ya.amenity.name,
      category: ya.amenity.category
    })),
    destinations: (y.destinations ?? []).map((yd: any) => ({
      id: yd.destination.id,
      slug: yd.destination.slug,
      name: yd.destination.name,
      displayName: yd.destination.displayName,
      marinaName: yd.marinaName,
      isHomePort: yd.isHomePort
    }))
  };
}

export async function registerYachtRoutes(fastify: FastifyInstance): Promise<void> {
  // Public: list yachts
  fastify.get('/api/v1/yachts', async (request) => {
    const parsed = publicListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new BadRequestError('Invalid yacht filter parameters.', parsed.error.issues);
    }
    const q = parsed.data;

    const where: Prisma.YachtWhereInput = {
      isVisible: true,
      isArchived: false
    };

    if (q.category && q.category.toLowerCase() !== 'all') {
      where.category = {
        OR: [
          { name: { equals: q.category, mode: 'insensitive' } },
          { slug: { equals: q.category, mode: 'insensitive' } }
        ]
      };
    }

    const andConditions: Prisma.YachtWhereInput[] = [];

    if (q.search) {
      andConditions.push({
        OR: [
          { name: { contains: q.search, mode: 'insensitive' } },
          { slug: { contains: q.search, mode: 'insensitive' } },
          { builder: { contains: q.search, mode: 'insensitive' } },
          { category: { name: { contains: q.search, mode: 'insensitive' } } }
        ]
      });
    }

    if (q.destination) {
      where.destinations = {
        some: {
          destination: {
            OR: [
              { name: { equals: q.destination, mode: 'insensitive' } },
              { slug: { equals: q.destination, mode: 'insensitive' } },
              { displayName: { contains: q.destination, mode: 'insensitive' } }
            ]
          }
        }
      };
    }

    if (q.featured !== undefined) {
      where.isFeatured = q.featured;
    }

    const styleUpper = q.charterStyle?.toUpperCase();
    if (styleUpper === 'OVERNIGHT') {
      andConditions.push({
        OR: [{ overnightHireEst: { not: null } }, { published3DayBase: { not: null } }]
      });
      if (q.minGuests) {
        where.maxBerths = { gte: q.minGuests };
      }
    } else if (q.minGuests) {
      andConditions.push({
        OR: [{ maxDayGuests: null }, { maxDayGuests: { gte: q.minGuests } }]
      });
    }

    if (andConditions.length > 0) {
      where.AND = andConditions;
    }

    let orderBy: Prisma.YachtOrderByWithRelationInput[] = [{ name: 'asc' }];
    if (q.sort === 'name_desc') orderBy = [{ name: 'desc' }];
    else if (q.sort === 'price_asc') orderBy = [{ dayHireEst: 'asc' }, { name: 'asc' }];
    else if (q.sort === 'price_desc') orderBy = [{ dayHireEst: 'desc' }, { name: 'asc' }];
    else if (q.sort === 'berths_desc') orderBy = [{ baseBerths: 'desc' }, { name: 'asc' }];
    else if (q.sort === 'featured') orderBy = [{ isFeatured: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }];

    const skip = (q.page - 1) * q.pageSize;
    const [total, items] = await Promise.all([
      fastify.prisma.yacht.count({ where }),
      fastify.prisma.yacht.findMany({
        where,
        skip,
        take: q.pageSize,
        orderBy,
        include: {
          category: true,
          images: { orderBy: { sortOrder: 'asc' } },
          amenities: { include: { amenity: true } },
          destinations: { include: { destination: true } }
        }
      })
    ]);

    return {
      data: items.map(formatPublicYacht),
      meta: {
        page: q.page,
        pageSize: q.pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / q.pageSize))
      }
    };
  });

  // Public: single yacht by UUID or slug
  fastify.get('/api/v1/yachts/:id', async (request) => {
    const { id } = z.object({ id: z.string().trim().min(1).max(160) }).parse(request.params);
    const where: Prisma.YachtWhereInput = UUID_RE.test(id)
      ? { id, isVisible: true, isArchived: false }
      : { slug: id, isVisible: true, isArchived: false };

    const yacht = await fastify.prisma.yacht.findFirst({
      where,
      include: {
        category: true,
        images: { orderBy: { sortOrder: 'asc' } },
        amenities: { include: { amenity: true } },
        destinations: { include: { destination: true } }
      }
    });

    if (!yacht) {
      throw new NotFoundError('Yacht not found.');
    }

    return { data: formatPublicYacht(yacht) };
  });

  // Public: destinations
  fastify.get('/api/v1/destinations', async () => {
    const destinations = await fastify.prisma.destination.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }]
    });
    return { data: destinations };
  });

  // Public: amenities
  fastify.get('/api/v1/amenities', async () => {
    const amenities = await fastify.prisma.amenity.findMany({
      orderBy: [{ category: 'asc' }, { name: 'asc' }]
    });
    return { data: amenities };
  });

  // Public: additional charter services / extras
  fastify.get('/api/v1/services', async () => {
    const services = await fastify.prisma.additionalService.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }]
    });
    return { data: services };
  });

  // Public: categories
  fastify.get('/api/v1/categories', async () => {
    const categories = await fastify.prisma.yachtCategory.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }]
    });
    return { data: categories };
  });

  // Admin: list all yachts (including hidden & archived)
  fastify.get(
    '/api/v1/admin/yachts',
    { preHandler: [fastify.requirePermission('yachts:read')] },
    async (request) => {
      const q = z
        .object({
          includeArchived: z
            .enum(['true', 'false'])
            .optional()
            .transform((v) => v === 'true'),
          search: z.string().trim().optional()
        })
        .parse(request.query ?? {});

      const yachts = await fastify.prisma.yacht.findMany({
        where: {
          ...(q.includeArchived ? {} : { isArchived: false }),
          ...(q.search
            ? {
                OR: [
                  { name: { contains: q.search, mode: 'insensitive' } },
                  { slug: { contains: q.search, mode: 'insensitive' } }
                ]
              }
            : {})
        },
        orderBy: [{ isArchived: 'asc' }, { name: 'asc' }],
        include: {
          category: true,
          images: { orderBy: { sortOrder: 'asc' } },
          amenities: { include: { amenity: true } },
          destinations: { include: { destination: true } },
          _count: { select: { bookings: true } }
        }
      });

      return { data: yachts };
    }
  );

  // Admin: create yacht
  fastify.post(
    '/api/v1/admin/yachts',
    { preHandler: [fastify.requirePermission('yachts:write')] },
    async (request, reply) => {
      const parsed = adminCreateYachtSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BadRequestError('Invalid yacht payload.', parsed.error.issues);
      }
      const d = parsed.data;
      if (d.maxBerths < d.baseBerths) {
        throw new BadRequestError('maxBerths must be greater than or equal to baseBerths.');
      }

      const existingSlug = await fastify.prisma.yacht.findUnique({ where: { slug: d.slug } });
      if (existingSlug) {
        throw new ConflictError(`A yacht with slug '${d.slug}' already exists.`);
      }

      const category = await fastify.prisma.yachtCategory.findFirst({
        where: UUID_RE.test(d.categorySlugOrId)
          ? { id: d.categorySlugOrId }
          : {
              OR: [
                { slug: d.categorySlugOrId },
                { name: { equals: d.categorySlugOrId, mode: 'insensitive' } }
              ]
            }
      });
      if (!category) {
        throw new BadRequestError(`Category '${d.categorySlugOrId}' does not exist.`);
      }

      const created = await fastify.prisma.yacht.create({
        data: {
          slug: d.slug,
          name: d.name,
          categoryId: category.id,
          description: d.description,
          berthNotes: d.berthNotes ?? null,
          baseBerths: d.baseBerths,
          maxBerths: d.maxBerths,
          maxDayGuests: d.maxDayGuests ?? null,
          dayHireEst: d.dayHireEst ?? null,
          overnightHireEst: d.overnightHireEst ?? null,
          published3DayBase: d.published3DayBase ?? null,
          minCharterDays: d.minCharterDays,
          lengthFt: d.lengthFt ?? null,
          builder: d.builder ?? null,
          cabins: d.cabins ?? null,
          crewCount: d.crewCount ?? null,
          features: d.features,
          specUrl: d.specUrl ?? null,
          additionalSpecUrl: d.additionalSpecUrl ?? null,
          marketBenchmark: d.marketBenchmark ?? null,
          familyOvernightFit: d.familyOvernightFit ?? null,
          sixGuestOvernightFit: d.sixGuestOvernightFit ?? null,
          isFeatured: d.isFeatured,
          isVisible: d.isVisible,
          ...(d.amenityIds?.length
            ? {
                amenities: {
                  create: d.amenityIds.map((amenityId) => ({ amenityId }))
                }
              }
            : {}),
          ...(d.destinationIds?.length
            ? {
                destinations: {
                  create: d.destinationIds.map((destinationId) => ({ destinationId }))
                }
              }
            : {}),
          ...(d.images?.length
            ? {
                images: {
                  create: d.images.map((img, i) => ({
                    url: img.url,
                    caption: img.caption ?? null,
                    altText: img.altText ?? `${d.name} - Photo ${i + 1}`,
                    sortOrder: img.sortOrder ?? i,
                    isPrimary: img.isPrimary ?? i === 0
                  }))
                }
              }
            : {})
        },
        include: {
          category: true,
          images: { orderBy: { sortOrder: 'asc' } },
          amenities: { include: { amenity: true } },
          destinations: { include: { destination: true } }
        }
      });

      await writeAuditLog(fastify.prisma, request, {
        action: 'YACHT_CREATED',
        entityType: 'Yacht',
        entityId: created.id,
        metadata: { slug: created.slug, name: created.name }
      });

      reply.code(201);
      return { data: created };
    }
  );

  // Admin: update yacht
  fastify.patch(
    '/api/v1/admin/yachts/:id',
    { preHandler: [fastify.requirePermission('yachts:write')] },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const parsed = adminUpdateYachtSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new BadRequestError('Invalid yacht update payload.', parsed.error.issues);
      }
      const d = parsed.data;

      const existing = await fastify.prisma.yacht.findUnique({ where: { id } });
      if (!existing) throw new NotFoundError('Yacht not found.');

      const nextBase = d.baseBerths ?? existing.baseBerths;
      const nextMax = d.maxBerths ?? existing.maxBerths;
      if (nextMax < nextBase) {
        throw new BadRequestError('maxBerths cannot be less than baseBerths.');
      }

      let categoryId: string | undefined;
      if (d.categorySlugOrId) {
        const cat = await fastify.prisma.yachtCategory.findFirst({
          where: UUID_RE.test(d.categorySlugOrId)
            ? { id: d.categorySlugOrId }
            : {
                OR: [
                  { slug: d.categorySlugOrId },
                  { name: { equals: d.categorySlugOrId, mode: 'insensitive' } }
                ]
              }
        });
        if (!cat) throw new BadRequestError(`Category '${d.categorySlugOrId}' does not exist.`);
        categoryId = cat.id;
      }

      const updated = await fastify.prisma.$transaction(async (tx) => {
        if (d.amenityIds !== undefined) {
          await tx.yachtAmenity.deleteMany({ where: { yachtId: id } });
          if (d.amenityIds.length > 0) {
            await tx.yachtAmenity.createMany({
              data: d.amenityIds.map((amenityId) => ({ yachtId: id, amenityId }))
            });
          }
        }

        if (d.destinationIds !== undefined) {
          await tx.yachtDestination.deleteMany({ where: { yachtId: id } });
          if (d.destinationIds.length > 0) {
            await tx.yachtDestination.createMany({
              data: d.destinationIds.map((destinationId) => ({ yachtId: id, destinationId }))
            });
          }
        }

        return tx.yacht.update({
          where: { id },
          data: {
            ...(d.slug !== undefined ? { slug: d.slug } : {}),
            ...(d.name !== undefined ? { name: d.name } : {}),
            ...(categoryId !== undefined ? { categoryId } : {}),
            ...(d.description !== undefined ? { description: d.description } : {}),
            ...(d.berthNotes !== undefined ? { berthNotes: d.berthNotes } : {}),
            ...(d.baseBerths !== undefined ? { baseBerths: d.baseBerths } : {}),
            ...(d.maxBerths !== undefined ? { maxBerths: d.maxBerths } : {}),
            ...(d.maxDayGuests !== undefined ? { maxDayGuests: d.maxDayGuests } : {}),
            ...(d.dayHireEst !== undefined ? { dayHireEst: d.dayHireEst } : {}),
            ...(d.overnightHireEst !== undefined ? { overnightHireEst: d.overnightHireEst } : {}),
            ...(d.published3DayBase !== undefined ? { published3DayBase: d.published3DayBase } : {}),
            ...(d.minCharterDays !== undefined ? { minCharterDays: d.minCharterDays } : {}),
            ...(d.lengthFt !== undefined ? { lengthFt: d.lengthFt } : {}),
            ...(d.builder !== undefined ? { builder: d.builder } : {}),
            ...(d.cabins !== undefined ? { cabins: d.cabins } : {}),
            ...(d.crewCount !== undefined ? { crewCount: d.crewCount } : {}),
            ...(d.features !== undefined ? { features: d.features } : {}),
            ...(d.specUrl !== undefined ? { specUrl: d.specUrl } : {}),
            ...(d.additionalSpecUrl !== undefined ? { additionalSpecUrl: d.additionalSpecUrl } : {}),
            ...(d.marketBenchmark !== undefined ? { marketBenchmark: d.marketBenchmark } : {}),
            ...(d.familyOvernightFit !== undefined
              ? { familyOvernightFit: d.familyOvernightFit }
              : {}),
            ...(d.sixGuestOvernightFit !== undefined
              ? { sixGuestOvernightFit: d.sixGuestOvernightFit }
              : {}),
            ...(d.isFeatured !== undefined ? { isFeatured: d.isFeatured } : {}),
            ...(d.isVisible !== undefined ? { isVisible: d.isVisible } : {}),
            ...(d.isArchived !== undefined ? { isArchived: d.isArchived } : {})
          },
          include: {
            category: true,
            images: { orderBy: { sortOrder: 'asc' } },
            amenities: { include: { amenity: true } },
            destinations: { include: { destination: true } }
          }
        });
      });

      await writeAuditLog(fastify.prisma, request, {
        action: 'YACHT_UPDATED',
        entityType: 'Yacht',
        entityId: updated.id,
        metadata: { slug: updated.slug, isVisible: updated.isVisible, isArchived: updated.isArchived }
      });

      return { data: updated };
    }
  );

  // Admin: archive yacht (safe soft-archive preserving referential integrity with bookings)
  fastify.delete(
    '/api/v1/admin/yachts/:id',
    { preHandler: [fastify.requirePermission('yachts:write')] },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const existing = await fastify.prisma.yacht.findUnique({ where: { id } });
      if (!existing) throw new NotFoundError('Yacht not found.');

      const archived = await fastify.prisma.yacht.update({
        where: { id },
        data: { isArchived: true, isVisible: false, isFeatured: false }
      });

      await writeAuditLog(fastify.prisma, request, {
        action: 'YACHT_ARCHIVED',
        entityType: 'Yacht',
        entityId: archived.id,
        metadata: { slug: archived.slug }
      });

      return { data: archived };
    }
  );

  // Admin: remove a gallery image from a yacht
  fastify.delete(
    '/api/v1/admin/yachts/:id/images/:imageId',
    { preHandler: [fastify.requirePermission('yachts:write')] },
    async (request) => {
      const { id, imageId } = z
        .object({ id: z.string().uuid(), imageId: z.string().uuid() })
        .parse(request.params);

      const image = await fastify.prisma.yachtImage.findFirst({
        where: { id: imageId, yachtId: id }
      });
      if (!image) throw new NotFoundError('Yacht image not found.');

      await fastify.prisma.yachtImage.delete({ where: { id: image.id } });

      await writeAuditLog(fastify.prisma, request, {
        action: 'YACHT_IMAGE_REMOVED',
        entityType: 'YachtImage',
        entityId: image.id,
        metadata: { yachtId: id, url: image.url }
      });

      return { data: { deleted: true, id: image.id } };
    }
  );
}
