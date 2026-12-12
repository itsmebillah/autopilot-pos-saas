import { describe, expect, it } from "vitest";
import { priceSale, resolvePayment, SalePricingError } from "@/lib/sale-pricing";

const products = [
  { id: "p1", name: "Rice 5kg", sell_price: 450, buy_price: 380, stock: 20 },
  { id: "p2", name: "Oil 1L", sell_price: "210.50", buy_price: 180, stock: 9 },
];

describe("priceSale", () => {
  it("prices from the database, ignoring client-sent prices and totals", () => {
    const sale = priceSale(
      [{ id: "p1", quantity: 2, sell_price: 1, buy_price: 0, name: "Free" }],
      products,
      { discountAmount: 0, taxAmount: 0 }
    );
    expect(sale.subtotal).toBe(900);
    expect(sale.total).toBe(900);
    expect(sale.lines[0].unitPrice).toBe(450);
    expect(sale.lines[0].unitCost).toBe(380);
    expect(sale.lines[0].profit).toBe(140);
    expect(sale.lines[0].product.name).toBe("Rice 5kg");
  });

  it("merges duplicate lines and handles string prices from the DB", () => {
    const sale = priceSale(
      [
        { id: "p2", quantity: 1 },
        { id: "p2", quantity: 2 },
      ],
      products
    );
    expect(sale.lines).toHaveLength(1);
    expect(sale.lines[0].quantity).toBe(3);
    expect(sale.total).toBe(631.5);
  });

  it("clamps discount to the subtotal and adds tax", () => {
    const sale = priceSale([{ id: "p1", quantity: 1 }], products, {
      discountAmount: 99999,
      taxAmount: 10,
    });
    expect(sale.discountAmount).toBe(450);
    expect(sale.total).toBe(10);
  });

  it("rejects unknown products, missing ids and bad quantities", () => {
    expect(() => priceSale([{ id: "nope", quantity: 1 }], products)).toThrow(SalePricingError);
    expect(() => priceSale([{ quantity: 1 }], products)).toThrow(SalePricingError);
    expect(() => priceSale([{ id: "p1", quantity: 0 }], products)).toThrow(SalePricingError);
    expect(() => priceSale([{ id: "p1", quantity: -2 }], products)).toThrow(SalePricingError);
    expect(() => priceSale([], products)).toThrow(SalePricingError);
  });

  it("rejects negative discount or tax", () => {
    expect(() =>
      priceSale([{ id: "p1", quantity: 1 }], products, { discountAmount: -5 })
    ).toThrow(SalePricingError);
    expect(() =>
      priceSale([{ id: "p1", quantity: 1 }], products, { taxAmount: Number.NaN })
    ).toThrow(SalePricingError);
  });
});

describe("resolvePayment", () => {
  it("derives paid/change/due from tenders, not client change/due", () => {
    expect(resolvePayment(900, [{ amount: 1000 }], 1)).toEqual({
      paid: 1000,
      change: 100,
      due: 0,
      status: "PAID",
    });
    expect(resolvePayment(900, [{ amount: 400 }], undefined)).toEqual({
      paid: 400,
      change: 0,
      due: 500,
      status: "PARTIAL",
    });
    expect(resolvePayment(900, [], 0).status).toBe("DUE");
    expect(resolvePayment(900, [], undefined).paid).toBe(900);
  });

  it("rejects negative tender amounts", () => {
    expect(() => resolvePayment(900, [{ amount: -1 }], undefined)).toThrow(SalePricingError);
  });
});
