import { describe, expect, it } from "vitest";
import { priceSale, resolvePayment, SalePricingError } from "@/lib/sale-pricing";
import {
  buildRecordSalePayload,
  mapRecordSaleError,
  normalisePayments,
  parseRecordedSale,
} from "@/lib/record-sale";

const products = [
  { id: "p1", name: "Rice 5kg", sell_price: 450, buy_price: 380, stock: 20 },
  { id: "p2", name: "Oil 1L", sell_price: 210.5, buy_price: 180, stock: 9 },
];

describe("buildRecordSalePayload", () => {
  it("sends only product ids and quantities, never client prices", () => {
    const priced = priceSale(
      [
        { id: "p1", quantity: 2, sell_price: 1 },
        { id: "p1", quantity: 1 },
        { id: "p2", quantity: 1 },
      ],
      products,
      { discountAmount: 50, taxAmount: 10 }
    );
    const payment = resolvePayment(priced.total, [{ method: "BKASH", amount: 2000 }], undefined);
    const payload = buildRecordSalePayload({
      invoiceNo: "STA-1",
      storeId: "store-1",
      cashierId: "user-1",
      priced,
      payments: [{ method: "BKASH", amount: 2000, transaction_ref: "TXN9" }],
      paidAmount: payment.paid,
      notes: "regular customer",
    });

    // Duplicate p1 lines were merged by priceSale, so stock is deducted once.
    expect(payload.p_items).toEqual([
      { product_id: "p1", quantity: 3 },
      { product_id: "p2", quantity: 1 },
    ]);
    expect(payload.p_discount_amount).toBe(50);
    expect(payload.p_tax_amount).toBe(10);
    expect(payload.p_payments).toEqual([
      { payment_method: "BKASH", amount: 2000, transaction_ref: "TXN9" },
    ]);
    expect(payload.p_notes).toBe("regular customer");
    expect(JSON.stringify(payload)).not.toContain("sell_price");
  });

  it("records a single CASH tender when no payments were sent", () => {
    const priced = priceSale([{ id: "p2", quantity: 1 }], products);
    const payload = buildRecordSalePayload({
      invoiceNo: "STA-2",
      priced,
      payments: [],
      paidAmount: priced.total,
    });
    expect(payload.p_store_id).toBeNull();
    expect(payload.p_cashier_id).toBeNull();
    expect(payload.p_notes).toBeNull();
    expect(payload.p_payments).toEqual([
      { payment_method: "CASH", amount: 210.5, transaction_ref: null },
    ]);
  });
});

describe("normalisePayments", () => {
  it("defaults blank methods to CASH and drops empty refs", () => {
    expect(normalisePayments([{ amount: 100 }, { payment_method: " CARD ", amount: "50" }], 0)).toEqual([
      { payment_method: "CASH", amount: 100, transaction_ref: null },
      { payment_method: "CARD", amount: 50, transaction_ref: null },
    ]);
  });

  it("rejects negative or non-numeric tender amounts", () => {
    expect(() => normalisePayments([{ amount: -1 }], 0)).toThrow(SalePricingError);
    expect(() => normalisePayments([{ amount: "abc" }], 0)).toThrow(SalePricingError);
  });
});

describe("parseRecordedSale", () => {
  it("returns the recorded sale, items and payments", () => {
    const recorded = parseRecordedSale({
      sale: { id: "sale-1", invoice_no: "STA-1", total: 900 },
      items: [{ product_id: "p1", quantity: 2 }],
      payments: [{ payment_method: "CASH", amount: 900 }],
    });
    expect(recorded.sale.id).toBe("sale-1");
    expect(recorded.items).toHaveLength(1);
    expect(recorded.payments).toHaveLength(1);
  });

  it("throws when the RPC result has no sale", () => {
    expect(() => parseRecordedSale(null)).toThrow("Sale was not recorded");
    expect(() => parseRecordedSale({ sale: {} })).toThrow("Sale was not recorded");
  });
});

describe("mapRecordSaleError", () => {
  it("turns VALIDATION raises into 400s without the prefix", () => {
    expect(
      mapRecordSaleError({ message: "VALIDATION: A cart item is not a known product" })
    ).toEqual({ status: 400, message: "A cart item is not a known product" });
  });

  it("explains a missing RPC as an unapplied migration", () => {
    const mapped = mapRecordSaleError({
      code: "PGRST202",
      message: "Could not find the function public.record_sale_atomic",
    });
    expect(mapped.status).toBe(500);
    expect(mapped.message).toContain("20260915000016_record_sale_atomic.sql");
  });

  it("keeps other database errors as 500s", () => {
    expect(mapRecordSaleError({ message: "duplicate key value" })).toEqual({
      status: 500,
      message: "duplicate key value",
    });
  });
});
