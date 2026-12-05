import 'dotenv/config';
import { prisma } from '../infrastructure/database/prismaClient.js';
import { hashPassword } from '../shared/auth/authUtils.js';

async function main(): Promise<void> {
  const email = (process.argv[2] || 'admin@vouchflow.io').trim().toLowerCase();
  const password = process.argv[3] || 'AdminStrongPass123!';
  const name = process.argv[4] || 'VouchFlow Super Admin';

  if (password.length < 8) {
    console.error('Error: Password must be at least 8 characters.');
    process.exit(1);
  }

  const passwordHash = await hashPassword(password);

  const admin = await prisma.user.upsert({
    where: { email },
    update: {
      name,
      passwordHash,
      role: 'SUPER_ADMIN',
      businessId: null,
    },
    create: {
      email,
      name,
      passwordHash,
      role: 'SUPER_ADMIN',
      businessId: null,
    },
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
    },
  });

  console.log('Super-Admin ready:', admin);
}

main()
  .catch((err) => {
    console.error('Failed to create Super-Admin:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });