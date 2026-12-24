import { Injectable } from '@nestjs/common';
import { InspectionOutcome, ReturnReason, ReturnStatus, SupplierReturnStatus } from '@prisma/client';
import { roundMoney } from '../common/utils/helpers';
import { PrismaService } from '../prisma/prisma.service';

function percentileAverage(totalMs: number, count: number): number | null {
  if (count === 0) return null;
  return Math.round((totalMs / count / 3_600_000) * 100) / 100;
}

@Injectable()
export class ReturnsReportsService {
  constructor(private readonly prisma: PrismaService) {}

  async summary(query: Record<string, string | undefined>) {
    const from = query.from ? new Date(query.from) : new Date(Date.now() - 90 * 86_400_000);
    const to = query.to ? new Date(`${query.to}T23:59:59.999Z`) : new Date();
    const createdFilter = { gte: from, lte: to };
    const returnWhere = { createdAt: createdFilter };

    const [
      returns,
      statusGroups,
      reasonGroups,
      refundAgg,
      refundByMethod,
      productSales,
      supplierReturnGroups,
      purchasedBySupplier,
      defectiveBySupplier,
      supplierReturns,
    ] = await Promise.all([
      this.prisma.returnRequest.findMany({
        where: returnWhere,
        select: {
          id: true, status: true, reason: true, quantity: true, supplierId: true,
          inspectionOutcome: true, createdAt: true, resolvedAt: true, closedAt: true,
          saleItemId: true, saleId: true,
        },
        take: 20000,
      }),
      this.prisma.returnRequest.groupBy({ by: ['status'], where: returnWhere, _count: { _all: true } }),
      this.prisma.returnRequest.groupBy({ by: ['reason'], where: returnWhere, _count: { _all: true }, _sum: { quantity: true } }),
      this.prisma.refund.aggregate({ where: { createdAt: createdFilter }, _sum: { amount: true }, _count: { _all: true } }),
      this.prisma.refund.groupBy({
        by: ['method'],
        where: { createdAt: createdFilter },
        _sum: { amount: true },
        _count: { _all: true },
      }),
      this.prisma.$queryRaw<{ productId: string; name: string; sku: string; soldQty: number }[]>`
        SELECT oi."productId" AS "productId", MAX(oi.name) AS name, MAX(oi.sku) AS sku,
               COALESCE(SUM(oi.quantity), 0)::int AS "soldQty"
        FROM "OrderItem" oi
        JOIN "Order" o ON o.id = oi."orderId"
        WHERE o."createdAt" >= ${from} AND o."createdAt" <= ${to}
          AND o.status NOT IN ('CANCELLED', 'REFUNDED')
          AND oi."productId" IS NOT NULL
        GROUP BY oi."productId"
        ORDER BY "soldQty" DESC
        LIMIT 80
      `,
      this.prisma.supplierReturn.groupBy({ by: ['status'], where: { createdAt: createdFilter }, _count: { _all: true } }),
      this.prisma.stockLot.groupBy({ by: ['supplierId'], _sum: { quantity: true } }),
      this.prisma.returnRequest.groupBy({
        by: ['supplierId', 'inspectionOutcome'],
        where: { supplierId: { not: null }, inspectionOutcome: { not: null } },
        _sum: { quantity: true },
      }),
      this.prisma.supplierReturn.findMany({
        where: { createdAt: createdFilter },
        select: { id: true, supplierId: true, status: true, expectedCredit: true, actualCredit: true },
      }),
    ]);

    const totalReturns = returns.length;
    const rejectedCount = returns.filter((row) => row.status === ReturnStatus.REJECTED).length;
    const validReturns = totalReturns - rejectedCount;

    const resolved = returns.filter((row) => row.resolvedAt);
    const avgResolutionHours = percentileAverage(
      resolved.reduce((sum, row) => sum + (row.resolvedAt!.getTime() - row.createdAt.getTime()), 0),
      resolved.length,
    );
    const closed = returns.filter((row) => row.closedAt);
    const avgCloseHours = percentileAverage(
      closed.reduce((sum, row) => sum + (row.closedAt!.getTime() - row.createdAt.getTime()), 0),
      closed.length,
    );

    // Return rate by product: returned qty / sold qty (and value-based rate).
    const saleItemIds = Array.from(new Set(returns.map((row) => row.saleItemId)));
    const saleItems = saleItemIds.length
      ? await this.prisma.orderItem.findMany({
          where: { id: { in: saleItemIds } },
          select: { id: true, productId: true, quantity: true, totalPrice: true, unitPrice: true, supplierId: true },
        })
      : [];
    const saleItemMap = new Map(saleItems.map((item) => [item.id, item]));
    const productReturns = new Map<string, { qty: number; value: number }>();
    const supplierReturnsMap = new Map<string, { qty: number; value: number }>();
    for (const row of returns) {
      if (row.status === ReturnStatus.REJECTED) continue;
      const item = saleItemMap.get(row.saleItemId);
      if (!item) continue;
      const value = Number(item.unitPrice) * row.quantity;
      const p = productReturns.get(item.productId) ?? { qty: 0, value: 0 };
      p.qty += row.quantity;
      p.value += value;
      productReturns.set(item.productId, p);
      if (item.supplierId) {
        const s = supplierReturnsMap.get(item.supplierId) ?? { qty: 0, value: 0 };
        s.qty += row.quantity;
        s.value += value;
        supplierReturnsMap.set(item.supplierId, s);
      }
    }
    const byProduct = productSales
      .filter((row) => row.productId && (productReturns.get(row.productId)?.qty ?? 0) > 0)
      .map((row) => {
        const returned = productReturns.get(row.productId) ?? { qty: 0, value: 0 };
        return {
          productId: row.productId,
          name: row.name,
          sku: row.sku,
          soldUnits: Number(row.soldQty),
          returnedUnits: returned.qty,
          returnRate: Number(row.soldQty) > 0 ? Math.round((returned.qty / Number(row.soldQty)) * 10000) / 100 : 0,
          returnedValue: roundMoney(returned.value),
        };
      })
      .sort((a, b) => b.returnRate - a.returnRate)
      .slice(0, 20);

    // Return rate / defect rate by supplier.
    const supplierIds = Array.from(new Set([
      ...Array.from(supplierReturnsMap.keys()),
      ...purchasedBySupplier.map((row) => row.supplierId),
      ...defectiveBySupplier.map((row) => row.supplierId).filter((value): value is string => Boolean(value)),
    ]));
    const suppliers = supplierIds.length
      ? await this.prisma.supplier.findMany({ where: { id: { in: supplierIds } }, select: { id: true, name: true, code: true, type: true } })
      : [];
    const supplierMap = new Map(suppliers.map((row) => [row.id, row]));
    const purchasedMap = new Map(purchasedBySupplier.map((row) => [row.supplierId, Number(row._sum.quantity ?? 0)]));
    const defectiveMap = new Map<string, number>();
    const defectOutcomes: InspectionOutcome[] = [InspectionOutcome.DEFECTIVE_SUPPLIER_FAULT, InspectionOutcome.SCRAP];
    for (const row of defectiveBySupplier) {
      if (!row.supplierId) continue;
      if (row.inspectionOutcome && defectOutcomes.includes(row.inspectionOutcome)) {
        defectiveMap.set(row.supplierId, (defectiveMap.get(row.supplierId) ?? 0) + Number(row._sum.quantity ?? 0));
      }
    }
    const bySupplier = supplierIds
      .map((supplierId) => {
        const supplier = supplierMap.get(supplierId);
        if (!supplier) return null;
        const purchased = purchasedMap.get(supplierId) ?? 0;
        const defective = defectiveMap.get(supplierId) ?? 0;
        const returned = supplierReturnsMap.get(supplierId) ?? { qty: 0, value: 0 };
        return {
          supplierId,
          name: supplier.name,
          code: supplier.code,
          type: supplier.type,
          purchasedUnits: purchased,
          returnedUnits: returned.qty,
          defectiveUnits: defective,
          returnRate: purchased > 0 ? Math.round((returned.qty / purchased) * 10000) / 100 : 0,
          defectRate: purchased > 0 ? Math.round((defective / purchased) * 10000) / 100 : 0,
          returnedValue: roundMoney(returned.value),
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .sort((a, b) => b.defectRate - a.defectRate || b.returnRate - a.returnRate);

    const byReason = Object.values(ReturnReason).map((reason) => {
      const group = reasonGroups.find((row) => row.reason === reason);
      return {
        reason,
        count: group?._count._all ?? 0,
        quantity: Number(group?._sum.quantity ?? 0),
        share: totalReturns > 0 ? Math.round(((group?._count._all ?? 0) / totalReturns) * 10000) / 100 : 0,
      };
    });

    const claimTotalExpected = supplierReturns.reduce((sum, row) => sum + Number(row.expectedCredit), 0);
    const claimTotalActual = supplierReturns.reduce((sum, row) => sum + Number(row.actualCredit), 0);
    const claimGroups = Object.values(SupplierReturnStatus).map((status) => {
      const group = supplierReturnGroups.find((row) => row.status === status);
      return {
        status,
        count: group?._count._all ?? 0,
        expectedCredit: roundMoney(supplierReturns.filter((row) => row.status === status).reduce((sum, row) => sum + Number(row.expectedCredit), 0)),
        actualCredit: roundMoney(supplierReturns.filter((row) => row.status === status).reduce((sum, row) => sum + Number(row.actualCredit), 0)),
      };
    });
    const openStatuses: SupplierReturnStatus[] = ['DRAFT', 'SENT', 'ACCEPTED'];
    const moneyRecoverable = supplierReturns
      .filter((row) => openStatuses.includes(row.status))
      .reduce((sum, row) => sum + Math.max(0, Number(row.expectedCredit) - Number(row.actualCredit)), 0);
    const pendingCreditNotes = supplierReturns
      .filter((row) => row.status === SupplierReturnStatus.ACCEPTED || row.status === SupplierReturnStatus.CREDIT_NOTE_RECEIVED)
      .reduce((sum, row) => sum + Number(row.expectedCredit), 0);

    const counts: Record<string, number> = {};
    for (const status of Object.values(ReturnStatus)) counts[status] = 0;
    for (const group of statusGroups) counts[group.status] = group._count._all;

    const refundByReturn = new Map<string, { count: number; amount: number }>(
      refundByMethod.map((row) => [row.method as string, { count: row._count._all, amount: Number(row._sum.amount ?? 0) }]),
    );
    const refundsByMethod = ['CASH', 'CARD', 'BANK', 'STORE_CREDIT'].map((method) => ({
      method,
      count: refundByReturn.get(method)?.count ?? 0,
      amount: roundMoney(refundByReturn.get(method)?.amount ?? 0),
    }));

    return {
      range: { from: from.toISOString(), to: to.toISOString() },
      returns: {
        total: totalReturns,
        valid: validReturns,
        rejected: rejectedCount,
        byStatus: counts,
        byReason,
        avgResolutionHours,
        avgCloseHours,
      },
      refunds: {
        total: roundMoney(Number(refundAgg._sum.amount ?? 0)),
        count: refundAgg._count._all,
        byMethod: refundsByMethod,
      },
      products: byProduct,
      suppliers: bySupplier,
      supplierClaims: {
        totalExpected: roundMoney(claimTotalExpected),
        totalActual: roundMoney(claimTotalActual),
        moneyRecoverable: roundMoney(moneyRecoverable),
        pendingCreditNotes: roundMoney(pendingCreditNotes),
        byStatus: claimGroups,
        total: supplierReturns.length,
      },
    };
  }
}
