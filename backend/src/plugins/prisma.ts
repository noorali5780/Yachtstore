import fp from 'fastify-plugin';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    prisma: PrismaClient;
  }
}

export function createPrismaClient(databaseUrl?: string): PrismaClient {
  return new PrismaClient(
    databaseUrl
      ? {
          datasources: { db: { url: databaseUrl } }
        }
      : undefined
  );
}

export default fp(async function prismaPlugin(
  fastify: FastifyInstance,
  opts: { prisma?: PrismaClient }
) {
  const prisma = opts.prisma ?? createPrismaClient();
  await prisma.$connect();
  fastify.decorate('prisma', prisma);

  fastify.addHook('onClose', async (instance) => {
    if (!opts.prisma) {
      await instance.prisma.$disconnect();
    }
  });
});
