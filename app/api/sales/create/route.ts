import { supabase } from "@/lib/supabase";
import { NextResponse } from "next/server";
import { generateInvoiceNumber, buildInvoiceData } from "@/lib/invoice-engine";
import { requireShopAuth } from "@/lib/auth-guard";
import { priceSale, resolvePayment } from "@/lib/sale-pricing";

export async function POST(req: Request) {
  try {
    const session = await requireShopAuth();

    const body = await req.json();
    const {
      cart = [],
      customer_name,
      customer_phone,
      discount_amount = 0,
      tax_amount = 0,
      paid_amount,
      payments = [],
      notes,
    } = body;
    // Deliberately NOT read from the client: total, change_amount,
    // due_amount and every per-item price/cost/name/stock field. Prices
    // are re-read from the products table below (see lib/sale-pricing.ts),
    // so a tampered request cannot under-price a sale or fake profit.

    if (!Array.isArray(cart) || cart.length === 0) {
      return NextResponse.json(
        { success: false, message: "Cart cannot be empty" },
        { status: 400 }
      );
    }

    // 0. Re-price the cart server-side from the database.
    const productIds = [
      ...new Set(
        cart
          .map((item: any) => item?.id)
          .filter((id: unknown): id is string => typeof id === "string" && id.trim() !== "")
      ),
    ];
    const { data: dbProducts, error: productsError } = await supabase
      .from("products")
      .select("id, name, sell_price, buy_price, stock")
      .in("id", productIds);

    if (productsError) {
      return NextResponse.json(
        { success: false, message: "Failed to load product prices" },
        { status: 500 }
      );
    }

    // Throws SalePricingError (400) for unknown products / bad quantities /
    // negative discount or tax, before anything is written.
    const priced = priceSale(cart, dbProducts || [], {
      discountAmount: discount_amount,
      taxAmount: tax_amount,
    });
    const payment = resolvePayment(priced.total, payments, paid_amount);

    const invoice_no = generateInvoiceNumber("STA");

    // 1. Insert Sales Record
    const { data: saleData, error: saleError } = await supabase
      .from("sales")
      .insert([
        {
          invoice_no,
          store_id: session.store?.id || null,
          cashier_id: session.user?.id || null,
          total: priced.total,
          discount_amount: priced.discountAmount,
          tax_amount: priced.taxAmount,
          paid_amount: payment.paid,
          change_amount: payment.change,
          due_amount: payment.due,
          payment_status: payment.status,
          notes: notes || null,
        },
      ])
      .select()
      .single();

    if (saleError || !saleData) {
      return NextResponse.json(
        { success: false, message: saleError?.message || "Failed to create sale record" },
        { status: 500 }
      );
    }

    // 2. Insert Sale Items (Preserving immutable transaction snapshot)
    const saleItems = priced.lines.map((line) => ({
      sale_id: saleData.id,
      product_id: line.product.id,
      product_name: line.product.name || "Product",
      quantity: line.quantity,
      unit_price: line.unitPrice,
      unit_cost: line.unitCost,
      price: line.unitPrice,
      cost: line.unitCost,
      subtotal: line.subtotal,
      total: line.subtotal,
      profit: line.profit,
    }));

    const { error: itemsError } = await supabase.from("sale_items").insert(saleItems);
    if (itemsError) {
      console.warn("Sale items insertion warning:", itemsError);
    }

    // 3. Insert Payment Tenders
    const paymentRows = (payments.length > 0 ? payments : [{ method: "CASH", amount: payment.paid }]).map(
      (p: any) => ({
        sale_id: saleData.id,
        payment_method: p.method || p.payment_method || "CASH",
        amount: Number(p.amount || 0),
        transaction_ref: p.transaction_ref || null,
      })
    );

    const { error: paymentsError } = await supabase.from("payments").insert(paymentRows);
    if (paymentsError) {
      console.warn("Payments insertion warning:", paymentsError);
    }

    // 4. Update Stock & Log Stock Movements Ledger (Server-authoritative)
    // Stock comes from the same database rows used for pricing; duplicate
    // cart lines were already merged, so each product is deducted once.
    for (const line of priced.lines) {
      const currentStock = Number(line.product.stock) || 0;
      const qtyDeducted = line.quantity;
      const newStock = Math.max(0, currentStock - qtyDeducted);

      // Update product stock
      await supabase
        .from("products")
        .update({ stock: newStock })
        .eq("id", line.product.id);

      // Record immutable stock movement
      try {
        await supabase.from("stock_movements").insert([
          {
            movement_type: "SALE",
            quantity: -qtyDeducted,
            previous_stock: currentStock,
            new_stock: newStock,
            reference_id: saleData.id,
            reference_type: "SALE",
            notes: `POS Sale: ${invoice_no}`,
          },
        ]);
      } catch {
        // Stock movement logging error non-blocking
      }
    }

    // 5. Fetch Store Settings to build complete Invoice snapshot
    const { data: settings } = await supabase
      .from("settings")
      .select("*")
      .limit(1)
      .single();

    const saleSnapshot = {
      ...saleData,
      customer_name,
      customer_phone,
      biller_name: session.profile.fullName,
    };

    const invoice = buildInvoiceData(
      saleSnapshot,
      saleItems,
      paymentRows,
      settings || {}
    );

    return NextResponse.json({
      success: true,
      invoice_no,
      sale_id: saleData.id,
      invoice,
    });
  } catch (err: unknown) {
    const error = err as Error & { status?: number };
    return NextResponse.json(
      { success: false, message: error.message || "Server Error" },
      { status: error.status || 500 }
    );
  }
}
