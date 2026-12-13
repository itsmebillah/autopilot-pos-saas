-- Atomic sale recording for the current POS checkout route.
--
-- Why this exists alongside 20260915000010_atomic_checkout_rpc.sql:
-- that function targets the newer store_products / master_products schema,
-- while POST /api/sales/create still writes to the live tables the app
-- actually uses today (products, sales, sale_items, payments,
-- stock_movements). The route used to insert into those tables one by one
-- and only console.warn on failure, so a failed items/payments insert left
-- a sale with no lines, and stock was deducted with a read-modify-write
-- that two simultaneous checkouts could race.
--
-- record_sale_atomic does the whole checkout in ONE transaction:
--   1. locks the product rows (SELECT ... FOR UPDATE, deterministic order)
--   2. re-reads prices/costs/stock from products and computes all totals
--      in the database (client-sent prices are never accepted)
--   3. inserts the sale, its items and its payment tenders
--   4. deducts stock and appends the stock_movements ledger rows
-- Any error rolls everything back: either the complete sale exists or
-- nothing was written.
--
-- Only columns the current route already writes are touched, so this is
-- safe to apply to the live database before deploying the matching route
-- change. Apply this migration BEFORE (or together with) that deploy;
-- the route calls this function and there is no non-atomic fallback.

CREATE OR REPLACE FUNCTION public.record_sale_atomic(
    p_invoice_no      TEXT,
    p_store_id        UUID,
    p_cashier_id      UUID,
    p_discount_amount NUMERIC,
    p_tax_amount      NUMERIC,
    p_items           JSONB, -- [{ "product_id": "...", "quantity": 2 }]
    p_payments        JSONB, -- [{ "payment_method": "CASH", "amount": 1000, "transaction_ref": null }]
    p_notes           TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
-- SECURITY INVOKER (the default) on purpose: the function runs with the
-- caller's permissions, exactly like the route's previous direct inserts,
-- so existing RLS policies keep deciding who may write. Prices are still
-- computed here from the products table, never taken from the caller.
SET search_path = public
AS $$
DECLARE
    v_merged_count  INTEGER;
    v_found_count   INTEGER := 0;
    v_rec           RECORD;
    v_lines         JSONB := '[]'::jsonb;
    v_subtotal      NUMERIC := 0;
    v_discount      NUMERIC := COALESCE(p_discount_amount, 0);
    v_tax           NUMERIC := COALESCE(p_tax_amount, 0);
    v_total         NUMERIC;
    v_paid          NUMERIC := 0;
    v_due           NUMERIC;
    v_change        NUMERIC;
    v_status        TEXT;
    v_payment       JSONB;
    v_amount        NUMERIC;
    v_sale          JSONB;
    v_sale_id       UUID;
    v_item_row      JSONB;
    v_items_out     JSONB := '[]'::jsonb;
    v_payment_row   JSONB;
    v_payments_out  JSONB := '[]'::jsonb;
    v_line          JSONB;
    v_new_stock     NUMERIC;
BEGIN
    IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array'
       OR jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'VALIDATION: Cart cannot be empty';
    END IF;
    IF v_discount < 0 THEN
        RAISE EXCEPTION 'VALIDATION: Discount must be a non-negative number';
    END IF;
    IF v_tax < 0 THEN
        RAISE EXCEPTION 'VALIDATION: Tax must be a non-negative number';
    END IF;

    -- Merge duplicate lines for the same product so each product is
    -- locked and deducted exactly once for the combined quantity.
    SELECT COUNT(*) INTO v_merged_count
    FROM (
        SELECT e->>'product_id' AS product_id
        FROM jsonb_array_elements(p_items) AS e
        GROUP BY e->>'product_id'
    ) AS merged;

    -- Lock every product row first, in a deterministic order, so two
    -- concurrent checkouts cannot interleave stock deductions or
    -- deadlock each other. Prices/costs/stock come from these rows.
    FOR v_rec IN
        SELECT p.id,
               p.name,
               p.sell_price,
               p.buy_price,
               p.stock,
               merged.quantity
        FROM products AS p
        JOIN (
            SELECT e->>'product_id' AS product_id,
                   SUM((e->>'quantity')::numeric) AS quantity
            FROM jsonb_array_elements(p_items) AS e
            GROUP BY e->>'product_id'
        ) AS merged ON p.id::text = merged.product_id
        ORDER BY p.id::text
        FOR UPDATE OF p
    LOOP
        v_found_count := v_found_count + 1;

        IF v_rec.quantity IS NULL OR v_rec.quantity <= 0 THEN
            RAISE EXCEPTION 'VALIDATION: Cart item quantity must be greater than zero';
        END IF;
        IF v_rec.sell_price IS NULL OR v_rec.sell_price < 0
           OR COALESCE(v_rec.buy_price, 0) < 0 THEN
            RAISE EXCEPTION 'Product "%" has an invalid price in the catalogue',
                COALESCE(v_rec.name, v_rec.id::text);
        END IF;

        v_subtotal := v_subtotal + ROUND(v_rec.sell_price * v_rec.quantity, 2);
        v_lines := v_lines || jsonb_build_object(
            'product_id',   v_rec.id,
            'product_name', COALESCE(v_rec.name, 'Product'),
            'quantity',     v_rec.quantity,
            'unit_price',   v_rec.sell_price,
            'unit_cost',    COALESCE(v_rec.buy_price, 0),
            'subtotal',     ROUND(v_rec.sell_price * v_rec.quantity, 2),
            'profit',       ROUND((v_rec.sell_price - COALESCE(v_rec.buy_price, 0)) * v_rec.quantity, 2),
            'previous_stock', COALESCE(v_rec.stock, 0)
        );
    END LOOP;

    IF v_found_count <> v_merged_count THEN
        RAISE EXCEPTION 'VALIDATION: A cart item is not a known product';
    END IF;

    -- Same money rules as lib/sale-pricing.ts: discount is clamped to the
    -- subtotal, total = subtotal - discount + tax, change/due/status are
    -- derived from the tenders actually sent.
    v_discount := LEAST(v_subtotal, ROUND(v_discount, 2));
    v_tax := ROUND(v_tax, 2);
    v_total := GREATEST(0, ROUND(v_subtotal - v_discount + v_tax, 2));

    IF p_payments IS NOT NULL AND jsonb_typeof(p_payments) = 'array' THEN
        FOR v_payment IN SELECT * FROM jsonb_array_elements(p_payments)
        LOOP
            v_amount := COALESCE((v_payment->>'amount')::numeric, 0);
            IF v_amount < 0 THEN
                RAISE EXCEPTION 'VALIDATION: Payment amount must be a non-negative number';
            END IF;
            v_paid := v_paid + v_amount;
        END LOOP;
    END IF;
    v_paid := ROUND(v_paid, 2);
    v_due := ROUND(GREATEST(0, v_total - v_paid), 2);
    v_change := ROUND(GREATEST(0, v_paid - v_total), 2);
    v_status := CASE
        WHEN v_due <= 0 THEN 'PAID'
        WHEN v_paid > 0 THEN 'PARTIAL'
        ELSE 'DUE'
    END;

    -- 1. Sale record.
    INSERT INTO sales (
        invoice_no, store_id, cashier_id, total, discount_amount,
        tax_amount, paid_amount, change_amount, due_amount,
        payment_status, notes
    ) VALUES (
        p_invoice_no, p_store_id, p_cashier_id, v_total, v_discount,
        v_tax, v_paid, v_change, v_due, v_status, p_notes
    )
    RETURNING to_jsonb(sales) INTO v_sale;
    v_sale_id := (v_sale->>'id')::uuid;

    -- 2. Line items (immutable price/cost snapshot), 3. stock deduction
    --    and its ledger row, per product.
    FOR v_line IN SELECT * FROM jsonb_array_elements(v_lines)
    LOOP
        INSERT INTO sale_items (
            sale_id, product_id, product_name, quantity, unit_price,
            unit_cost, price, cost, subtotal, total, profit
        ) VALUES (
            v_sale_id,
            (v_line->>'product_id')::uuid,
            v_line->>'product_name',
            (v_line->>'quantity')::numeric,
            (v_line->>'unit_price')::numeric,
            (v_line->>'unit_cost')::numeric,
            (v_line->>'unit_price')::numeric,
            (v_line->>'unit_cost')::numeric,
            (v_line->>'subtotal')::numeric,
            (v_line->>'subtotal')::numeric,
            (v_line->>'profit')::numeric
        )
        RETURNING to_jsonb(sale_items) INTO v_item_row;
        v_items_out := v_items_out || v_item_row;

        -- Stock is clamped at zero, matching the previous route behaviour
        -- (overselling was allowed and simply bottomed stock out at 0).
        v_new_stock := GREATEST(
            0,
            (v_line->>'previous_stock')::numeric - (v_line->>'quantity')::numeric
        );
        UPDATE products
        SET stock = v_new_stock
        WHERE id::text = v_line->>'product_id';

        INSERT INTO stock_movements (
            movement_type, quantity, previous_stock, new_stock,
            reference_id, reference_type, notes
        ) VALUES (
            'SALE',
            -(v_line->>'quantity')::numeric,
            (v_line->>'previous_stock')::numeric,
            v_new_stock,
            v_sale_id,
            'SALE',
            'POS Sale: ' || p_invoice_no
        );
    END LOOP;

    -- 4. Payment tenders.
    IF p_payments IS NOT NULL AND jsonb_typeof(p_payments) = 'array' THEN
        FOR v_payment IN SELECT * FROM jsonb_array_elements(p_payments)
        LOOP
            INSERT INTO payments (
                sale_id, payment_method, amount, transaction_ref
            ) VALUES (
                v_sale_id,
                COALESCE(NULLIF(v_payment->>'payment_method', ''), 'CASH'),
                COALESCE((v_payment->>'amount')::numeric, 0),
                v_payment->>'transaction_ref'
            )
            RETURNING to_jsonb(payments) INTO v_payment_row;
            v_payments_out := v_payments_out || v_payment_row;
        END LOOP;
    END IF;

    RETURN jsonb_build_object(
        'sale', v_sale,
        'items', v_items_out,
        'payments', v_payments_out
    );
END;
$$;

-- Explicit grants matching how the route connects today (service role on
-- the server when configured, otherwise the anon/authenticated roles under
-- the existing RLS policies). Tighten this once the server is confirmed to
-- always use the service role key.
REVOKE EXECUTE ON FUNCTION public.record_sale_atomic(
    TEXT, UUID, UUID, NUMERIC, NUMERIC, JSONB, JSONB, TEXT
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_sale_atomic(
    TEXT, UUID, UUID, NUMERIC, NUMERIC, JSONB, JSONB, TEXT
) TO anon, authenticated, service_role;
