# Returns, Defects & Refunds module

End-to-end customer returns, inspection, refunds, supplier traceability and supplier claims (RTV) for ZapCart.

## Backend (NestJS + Prisma)

### Models (migration `backend/prisma/migrations/20261221000000_returns_suppliers_refunds`)
- `Supplier` — type (`AGENT | DEALER | SHOP`), contact, payment terms, `returnWindowDays`, `warrantyDays`, warranty terms.
- `PurchaseBatch` (GRN) + `PurchaseBatchItem` — supplier, invoice, received date, unit cost, lot quantities.
- `StockLot` — remaining lot quantity per warehouse; consumed FIFO on checkout and restored on cancel/return.
- `StockUnit` — serial / IMEI tracked units (`IN_STOCK | SOLD | DEFECTIVE | SCRAP | CLAIMED`).
- `ReturnRequest` + `ReturnEvent` — returnNo, sale/saleItem/customer, reason, photos, resolution, status, inspection fields, supplier/batch/lot/serial links, timeline.
- `Refund` — partial refunds, `idempotencyKey` unique, method (`CASH | CARD | BANK | STORE_CREDIT`), threshold approval.
- `SupplierReturn` + `SupplierReturnItem` — RTV claim per supplier with expected/actual credit.
- `Inventory.defectiveQuantity` (unsellable bucket), `Inventory.purchasedQuantity`; `OrderItem.supplierId`, `purchaseBatchId`, `stockLotId`, `serialNo`, `returnedQty`.

### Return status machine (`backend/src/returns/returns.state.ts`)
```
REQUESTED → APPROVED → RECEIVED → INSPECTED → REFUNDED | REPLACED | CREDITED | REPAIRED → CLOSED
REQUESTED → REJECTED → CLOSED
```
Supplier claim: `DRAFT → SENT → ACCEPTED → CREDIT_NOTE_RECEIVED | REPLACED | REJECTED`.

### Inspection → stock effects (transactional)
- `RESELLABLE` → `Inventory.quantity += qty` (sellable again) and lot restored.
- `DEFECTIVE_SUPPLIER_FAULT | DAMAGED_BY_CUSTOMER | SCRAP` → `Inventory.defectiveQuantity += qty` (never sold).
- Sending a claim (`SENT`) removes units from the defective bucket; `REJECTED` returns them; serial units move `DEFECTIVE → CLAIMED`.

### Endpoints
| Method | Path | Roles | Notes |
|---|---|---|---|
| GET | `/api/returns/eligible-items?search=` | any authenticated | Delivered/shipped sale items with returnable qty |
| POST | `/api/returns` | customer (own) / STAFF / ADMIN | Eligibility: return window, warranty, already-returned qty, serial reuse |
| GET | `/api/returns` | own returns; staff/finance all | `page,limit,status,reason,supplierId,saleId,productId,serialNo,search,from,to` |
| GET | `/api/returns/:id` | owner or staff/finance | Includes timeline, supplier/batch/lot/serial traceability, refunds |
| PATCH | `/api/returns/:id/approve` | STAFF / ADMIN | Body `{ note? }` |
| PATCH | `/api/returns/:id/reject` | STAFF / ADMIN | Body `{ note? }` |
| PATCH | `/api/returns/:id/receive` | STAFF / ADMIN | Body `{ conditionOnReceipt?, note? }` |
| PATCH | `/api/returns/:id/inspect` | STAFF / ADMIN | Body `{ outcome, notes?, supplierId?, serialNo? }` |
| PATCH | `/api/returns/:id/resolve` | STAFF / ADMIN | Body `{ resolution?, note?, refundAmount?, refundMethod?, idempotencyKey? }` |
| PATCH | `/api/returns/:id/close` | STAFF / ADMIN | Body `{ note? }` |
| POST | `/api/refunds` | STAFF / ADMIN | Body `{ orderId? , returnId?, amount, method, idempotencyKey?, note? }`; above `REFUND_APPROVAL_THRESHOLD` needs ADMIN |
| GET | `/api/refunds` | ADMIN / STAFF / FINANCE | Paginated, filter `orderId, returnId, method, from, to, search` |
| GET/POST | `/api/admin/suppliers` | read: ADMIN/STAFF/FINANCE; create: ADMIN/STAFF | `page,limit,type,status,search` |
| GET/PATCH/DELETE | `/api/admin/suppliers/:id` | patch: ADMIN/STAFF; delete: ADMIN | Delete deactivates if history exists |
| GET | `/api/admin/suppliers/:id/defects` | ADMIN / STAFF / FINANCE | Defect rate, purchased/defective/scrap units, open claims, credit due, claims |
| GET/POST | `/api/admin/purchases` | read: ADMIN/STAFF/FINANCE; create: ADMIN/STAFF | GRN + stock lots + optional serials; `receiveStock:false` creates a draft GRN |
| PATCH | `/api/admin/purchases/:id/receive` | ADMIN / STAFF | Receive a draft GRN (optional serials) |
| GET/POST | `/api/supplier-returns` | read: ADMIN/STAFF/FINANCE; create: ADMIN/STAFF | Groups all unclaimed inspected defective returns of a supplier (or `returnIds`) |
| GET | `/api/supplier-returns/:id` | ADMIN / STAFF / FINANCE | |
| PATCH | `/api/supplier-returns/:id/status` | ADMIN / STAFF | Body `{ status, actualCredit?, note? }` |
| GET | `/api/admin/reports/returns?from=&to=` | ADMIN / STAFF / FINANCE | Totals, status/reason breakdown, avg resolution time, refunds by method, product return rates, supplier defect rates, claims/recoverable money |

Photo uploads: `POST /api/uploads?folder=returns` (multipart `file`, JPEG/PNG/WebP/GIF/AVIF, max 5 MB) — available to any signed-in member for return evidence; local `backend/uploads/returns` or S3 when configured.

### Environment
```
RETURN_WINDOW_DAYS=14          # customer return window for non-warranty reasons
WARRANTY_DAYS=30               # defect/warranty window (max of this and supplier.warrantyDays)
REFUND_APPROVAL_THRESHOLD=5000 # refunds above this need ADMIN
```

### Traceability flow
1. Admin receives a purchase batch (GRN) from a supplier → `StockLot` rows are created and `Inventory.quantity` incremented.
2. Checkout consumes lots FIFO for the chosen warehouse; each sold portion becomes an `OrderItem` with `supplierId/purchaseBatchId/stockLotId` (legacy untracked stock stays null).
3. A return copies the sale item's supplier/batch/lot provenance; inspection updates stock buckets; a supplier claim groups defective returns and tracks expected vs actual credit.

### Tests
- `cd backend && npm run test:returns` — state machine, eligibility, refund limits/idempotency/threshold, resellable vs defective stock effects, partial refunds, supplier defect summary, reports.
- Tests require an isolated migrated database (`DATABASE_URL` pointing at `zapcart_accounts_test_<n>`).

## Mobile app (Flutter)

- Models: `lib/data/models/returns.dart` (supplier, return request, events, refunds, claims, defects summary, reports).
- Repository: `lib/data/repositories/returns_repository.dart`; multipart upload via `ApiClient.uploadFile`.
- View models: `lib/ui/features/returns/returns_view_models.dart` (`ReturnsViewModel`, `ReturnDetailViewModel`, `SupplierDefectsViewModel`, `SupplierReturnsViewModel`, `ReturnsReportsViewModel`).
- Screens: `lib/ui/features/returns/views/returns_list_view.dart` (Returns list with status chips, search, barcode/IMEI scan, Create Return sheet with photos + compression, Return Detail with timeline/traceability/actions, Inspection sheet, Resolve/Refund sheet) and `returns_admin_views.dart` (Supplier defects dashboard, Supplier claims list with status actions + credit note entry, Reports with charts).
- Navigation: workspace option **Returns** (all signed-in members, `/returns` route) and Admin → Manage → **Returns & refunds**.
- Permissions: customers see/create their own returns; staff create/approve/receive/inspect/resolve/claims; admin approves refunds above the threshold; finance has read access to reports/claims.

## API docs
- OpenAPI: `backend/docs/returns/openapi.yaml`
- Postman collection: `backend/docs/returns/postman_collection.json`
