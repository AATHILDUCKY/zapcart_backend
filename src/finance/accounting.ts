import { Prisma } from '@prisma/client';

export const currency = 'LKR';
// Asia/Colombo is UTC+05:30 all year (no daylight saving).
const COLOMBO_OFFSET_MS = 330 * 60 * 1000;
const calendar = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Colombo', year: 'numeric', month: '2-digit', day: '2-digit',
});

function colomboDate(now: Date) {
  const parts = calendar.formatToParts(now);
  const part = (name: Intl.DateTimeFormatPartTypes) => Number(parts.find(p => p.type === name)?.value);
  return { year: part('year'), month: part('month'), day: part('day') };
}

/**
 * Contributions are accepted on any day. On Colombo's first day they become
 * active immediately; on every other day they become active at the next
 * month start (00:00 Asia/Colombo on the 1st).
 */
export function investmentTiming(now = new Date()) {
  const { year, month, day } = colomboDate(now);
  const activatesNow = day === 1;
  // Date.UTC takes a 0-based month, so the 1-based month is the next month start.
  const nextMonthStart = new Date(Date.UTC(year, month, 1) - COLOMBO_OFFSET_MS);
  return { activatesNow, effectiveAt: activatesNow ? now : nextMonthStart, nextMonthStart };
}

export function investmentEffectiveAt(now = new Date()) {
  return investmentTiming(now).effectiveAt;
}

/** `date` is the activation date for a contribution recorded now. */
export function investmentWindow(now = new Date()) {
  const { activatesNow, effectiveAt, nextMonthStart } = investmentTiming(now);
  return {
    open: true,
    activatesNow,
    date: calendar.format(effectiveAt),
    nextActivationAt: nextMonthStart.toISOString(),
    timeZone: 'Asia/Colombo',
  };
}

export function minor(value: Prisma.Decimal.Value) {
  return BigInt(new Prisma.Decimal(value).mul(100).toFixed(0));
}

export function money(units: bigint) {
  return new Prisma.Decimal(units.toString()).div(100);
}

// Hamilton apportionment. Stable input order breaks exact remainder ties.
export function allocate(units: bigint, weights: bigint[]) {
  const sum = weights.reduce((a, b) => a + b, 0n);
  if (!sum) return weights.map(() => 0n);
  const shares = weights.map(weight => units * weight / sum);
  const ranked = weights.map((weight, i) => ({ i, remainder: units * weight % sum }))
    .sort((a, b) => Number(b.remainder - a.remainder));
  const remainder = units - shares.reduce((a, b) => a + b, 0n);
  for (let i = 0; i < Number(remainder); i++) shares[ranked[i].i]++;
  return shares;
}

type Totals = { sales: Prisma.Decimal; commission: Prisma.Decimal; proceeds: Prisma.Decimal;
  margin: Prisma.Decimal; missingCosts: number };

export async function saleTotals(tx: Prisma.TransactionClient, ownerId?: string) {
  const owner = ownerId ? Prisma.sql`AND i."sellerOwnerId" = ${ownerId}::uuid` : Prisma.empty;
  const [row] = await tx.$queryRaw<Totals[]>`
    SELECT COALESCE(SUM(i."netSales"),0) sales, COALESCE(SUM(i."platformFee"),0) commission,
      COALESCE(SUM(i."netSales" - i."platformFee") FILTER (WHERE i."sellerOwnerId" IS NOT NULL),0) proceeds,
      COALESCE(SUM(i."netSales" - i."platformFee" - i."unitCost"*i.quantity)
        FILTER (WHERE ${Boolean(ownerId)} OR i."sellerOwnerId" IS NULL),0) margin,
      COUNT(*) FILTER (WHERE i."unitCost" IS NULL AND (${Boolean(ownerId)} OR i."sellerOwnerId" IS NULL))::int AS "missingCosts"
    FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId"
    WHERE o.currency='LKR' AND o.status='DELIVERED' AND o."paymentStatus"='PAID'
      AND i."netSales" IS NOT NULL ${owner}`;
  return row;
}

export async function marketplace(tx: Prisma.TransactionClient) {
  const [sales, shipping, courier, reserved, costs] = await Promise.all([
    saleTotals(tx),
    tx.order.aggregate({ where: { currency, status: 'DELIVERED', paymentStatus: 'PAID' }, _sum: { shippingAmount: true } }),
    tx.delivery.aggregate({ where: { status: 'DELIVERED', order: { currency } }, _sum: { fee: true } }),
    tx.revenueEntry.aggregate({ where: { currency, source: 'MARKETPLACE' }, _sum: { amount: true } }),
    tx.revenueEntry.aggregate({ where: { currency }, _sum: { operatingExpense: true } }),
  ]);
  const remaining = sales.commission.plus(sales.margin).plus(shipping._sum.shippingAmount ?? 0)
    .minus(courier._sum.fee ?? 0).minus(reserved._sum.amount ?? 0).minus(costs._sum.operatingExpense ?? 0);
  return { expenses: Number(costs._sum.operatingExpense ?? 0), commission: Number(sales.commission), directMargin: Number(sales.margin),
    sellerProceeds: Number(sales.proceeds), missingCosts: sales.missingCosts,
    remaining: Number(remaining), shipping: Number(shipping._sum.shippingAmount ?? 0), courier: Number(courier._sum.fee ?? 0) };
}
