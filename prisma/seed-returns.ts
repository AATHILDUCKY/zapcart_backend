import { PrismaClient, SupplierType } from '@prisma/client';

const prisma = new PrismaClient();

const suppliers = [
  {
    code: 'SUP-ALPHA',
    name: 'Alpha Traders',
    type: SupplierType.DEALER,
    contactPerson: 'Kasun Perera',
    phone: '0771234567',
    paymentTerms: 'Net 30',
    returnWindowDays: 7,
    warrantyDays: 90,
    warrantyTerms: '90 days against manufacturing defects',
    address: 'Colombo 03',
  },
  {
    code: 'SUP-TECHLINK',
    name: 'TechLink Agents',
    type: SupplierType.AGENT,
    contactPerson: 'Nimal Fernando',
    phone: '0719876543',
    paymentTerms: '50% advance, 50% on delivery',
    returnWindowDays: 5,
    warrantyDays: 180,
    warrantyTerms: '6 months replacement warranty',
    address: 'Kandy',
  },
  {
    code: 'SUP-MEGASHOP',
    name: 'Mega Accessories Shop',
    type: SupplierType.SHOP,
    contactPerson: 'Fathima Rizwan',
    phone: '0765554444',
    paymentTerms: 'Cash on delivery',
    returnWindowDays: 3,
    warrantyDays: 0,
    warrantyTerms: 'No manufacturer warranty',
    address: 'Trincomalee',
  },
];

async function main() {
  for (const supplier of suppliers) {
    const existing = await prisma.supplier.findUnique({ where: { code: supplier.code } });
    if (existing) {
      console.log(`  ✓ Supplier exists: ${supplier.name}`);
      continue;
    }
    await prisma.supplier.create({ data: { ...supplier, isActive: true } });
    console.log(`  ✓ Supplier created: ${supplier.name}`);
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
