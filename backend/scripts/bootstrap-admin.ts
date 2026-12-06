import { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { hashPassword } from '../src/utils/crypto.js';

const bootstrapEnvSchema = z.object({
  ADMIN_BOOTSTRAP_EMAIL: z.string().trim().email(),
  ADMIN_BOOTSTRAP_USERNAME: z
    .string()
    .trim()
    .min(3)
    .max(60)
    .regex(/^[a-z0-9_.-]+$/i),
  ADMIN_BOOTSTRAP_NAME: z.string().trim().min(2).max(160).default('YatchBeast Administrator'),
  ADMIN_BOOTSTRAP_PASSWORD: z.string().min(8, 'Bootstrap password must be at least 8 characters')
});

async function main() {
  const parsed = bootstrapEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const missing = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    console.error(`Bootstrap validation failed: ${missing}`);
    console.error(
      'Usage: ADMIN_BOOTSTRAP_EMAIL=... ADMIN_BOOTSTRAP_USERNAME=... ADMIN_BOOTSTRAP_PASSWORD=... npm run bootstrap:admin'
    );
    process.exit(1);
  }

  const prisma = new PrismaClient();
  try {
    const role = await prisma.role.upsert({
      where: { name: 'SUPER_ADMIN' },
      update: {},
      create: {
        name: 'SUPER_ADMIN',
        description: 'Full administrative control including user management'
      }
    });

    const email = parsed.data.ADMIN_BOOTSTRAP_EMAIL.toLowerCase();
    const username = parsed.data.ADMIN_BOOTSTRAP_USERNAME.toLowerCase();
    const passwordHash = await hashPassword(parsed.data.ADMIN_BOOTSTRAP_PASSWORD);

    const admin = await prisma.adminUser.upsert({
      where: { email },
      update: {
        username,
        fullName: parsed.data.ADMIN_BOOTSTRAP_NAME,
        passwordHash,
        roleId: role.id,
        isActive: true
      },
      create: {
        email,
        username,
        fullName: parsed.data.ADMIN_BOOTSTRAP_NAME,
        passwordHash,
        roleId: role.id,
        isActive: true
      }
    });

    await prisma.auditLog.create({
      data: {
        adminUserId: admin.id,
        action: 'ADMIN_BOOTSTRAPPED',
        entityType: 'AdminUser',
        entityId: admin.id,
        metadata: { email: admin.email, username: admin.username, role: 'SUPER_ADMIN' }
      }
    });

    console.log(`Administrator '${admin.username}' (${admin.email}) bootstrapped with SUPER_ADMIN role.`);
  } finally {
    await prisma.$disconnect();
  }
}

void main();
