import { describe, expect, it } from "vitest";
import {
  computeCartTax,
  computeLineTax,
  taxRuleFor,
} from "../src/tax.ts";
import type { ShippingTreatment, TaxClass } from "../src/tax.ts";

describe("computeCartTax", () => {
  it("rounds QC GST and QST separately per line (penny rounding)", () => {
    const cart = computeCartTax({
      destination: { province: "QC" },
      date: "2025-06-01",
      lines: [{ id: "line-1", amount_cents: 1999, tax_class: "standard" }],
    });

    expect(cart.jurisdiction).toBe("QC");
    expect(cart.date).toBe("2025-06-01");
    expect(cart.lines).toEqual([
      {
        id: "line-1",
        tax_class: "standard",
        base_cents: 1999,
        gross_cents: 299,
        rebate_cents: 0,
        collected_cents: 299,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: 1999,
            gross_cents: 100,
            rebate_cents: 0,
            collected_cents: 100,
          },
          {
            kind: "QST",
            jurisdiction: "QC",
            rate_tenths_bp: 9975,
            base_cents: 1999,
            gross_cents: 199,
            rebate_cents: 0,
            collected_cents: 199,
          },
        ],
      },
    ]);
    expect(cart.shipping).toEqual([]);
    expect(cart.goods_cents).toBe(1999);
    expect(cart.shipping_cents).toBe(0);
    expect(cart.gross_cents).toBe(299);
    expect(cart.rebate_cents).toBe(0);
    expect(cart.tax_cents).toBe(299);
    expect(cart.total_cents).toBe(2298);
    expect(cart.components).toEqual([
      {
        kind: "GST",
        jurisdiction: "CA",
        rate_tenths_bp: 5000,
        base_cents: 1999,
        gross_cents: 100,
        rebate_cents: 0,
        collected_cents: 100,
      },
      {
        kind: "QST",
        jurisdiction: "QC",
        rate_tenths_bp: 9975,
        base_cents: 1999,
        gross_cents: 199,
        rebate_cents: 0,
        collected_cents: 199,
      },
    ]);
  });

  it("handles a BC mixed book and giftware cart with PST exempt on books", () => {
    const cart = computeCartTax({
      destination: { province: "BC" },
      date: "2025-06-01",
      lines: [
        { id: "book", amount_cents: 1500, tax_class: "book" },
        { id: "gift", amount_cents: 2500, tax_class: "standard" },
      ],
    });

    expect(cart.lines).toEqual([
      {
        id: "book",
        tax_class: "book",
        base_cents: 1500,
        gross_cents: 75,
        rebate_cents: 0,
        collected_cents: 75,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: 1500,
            gross_cents: 75,
            rebate_cents: 0,
            collected_cents: 75,
          },
        ],
      },
      {
        id: "gift",
        tax_class: "standard",
        base_cents: 2500,
        gross_cents: 300,
        rebate_cents: 0,
        collected_cents: 300,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: 2500,
            gross_cents: 125,
            rebate_cents: 0,
            collected_cents: 125,
          },
          {
            kind: "PST",
            jurisdiction: "BC",
            rate_tenths_bp: 7000,
            base_cents: 2500,
            gross_cents: 175,
            rebate_cents: 0,
            collected_cents: 175,
          },
        ],
      },
    ]);
    expect(cart.goods_cents).toBe(4000);
    expect(cart.shipping_cents).toBe(0);
    expect(cart.gross_cents).toBe(375);
    expect(cart.rebate_cents).toBe(0);
    expect(cart.tax_cents).toBe(375);
    expect(cart.total_cents).toBe(4375);
    expect(cart.components).toEqual([
      {
        kind: "GST",
        jurisdiction: "CA",
        rate_tenths_bp: 5000,
        base_cents: 4000,
        gross_cents: 200,
        rebate_cents: 0,
        collected_cents: 200,
      },
      {
        kind: "PST",
        jurisdiction: "BC",
        rate_tenths_bp: 7000,
        base_cents: 2500,
        gross_cents: 175,
        rebate_cents: 0,
        collected_cents: 175,
      },
    ]);
  });

  it("handles a MB mixed book and giftware cart with RST exempt on books", () => {
    const cart = computeCartTax({
      destination: { province: "MB" },
      date: "2025-06-01",
      lines: [
        { id: "book", amount_cents: 1000, tax_class: "book" },
        { id: "gift", amount_cents: 3000, tax_class: "standard" },
      ],
    });

    expect(cart.lines).toEqual([
      {
        id: "book",
        tax_class: "book",
        base_cents: 1000,
        gross_cents: 50,
        rebate_cents: 0,
        collected_cents: 50,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: 1000,
            gross_cents: 50,
            rebate_cents: 0,
            collected_cents: 50,
          },
        ],
      },
      {
        id: "gift",
        tax_class: "standard",
        base_cents: 3000,
        gross_cents: 360,
        rebate_cents: 0,
        collected_cents: 360,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: 3000,
            gross_cents: 150,
            rebate_cents: 0,
            collected_cents: 150,
          },
          {
            kind: "RST",
            jurisdiction: "MB",
            rate_tenths_bp: 7000,
            base_cents: 3000,
            gross_cents: 210,
            rebate_cents: 0,
            collected_cents: 210,
          },
        ],
      },
    ]);
    expect(cart.goods_cents).toBe(4000);
    expect(cart.gross_cents).toBe(410);
    expect(cart.rebate_cents).toBe(0);
    expect(cart.tax_cents).toBe(410);
    expect(cart.total_cents).toBe(4410);
    expect(cart.components).toEqual([
      {
        kind: "GST",
        jurisdiction: "CA",
        rate_tenths_bp: 5000,
        base_cents: 4000,
        gross_cents: 200,
        rebate_cents: 0,
        collected_cents: 200,
      },
      {
        kind: "RST",
        jurisdiction: "MB",
        rate_tenths_bp: 7000,
        base_cents: 3000,
        gross_cents: 210,
        rebate_cents: 0,
        collected_cents: 210,
      },
    ]);
  });

  it("handles a SK mixed book and giftware cart with PST exempt on books", () => {
    const cart = computeCartTax({
      destination: { province: "SK" },
      date: "2025-06-01",
      lines: [
        { id: "book", amount_cents: 2000, tax_class: "book" },
        { id: "gift", amount_cents: 1500, tax_class: "standard" },
      ],
    });

    expect(cart.lines).toEqual([
      {
        id: "book",
        tax_class: "book",
        base_cents: 2000,
        gross_cents: 100,
        rebate_cents: 0,
        collected_cents: 100,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: 2000,
            gross_cents: 100,
            rebate_cents: 0,
            collected_cents: 100,
          },
        ],
      },
      {
        id: "gift",
        tax_class: "standard",
        base_cents: 1500,
        gross_cents: 165,
        rebate_cents: 0,
        collected_cents: 165,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: 1500,
            gross_cents: 75,
            rebate_cents: 0,
            collected_cents: 75,
          },
          {
            kind: "PST",
            jurisdiction: "SK",
            rate_tenths_bp: 6000,
            base_cents: 1500,
            gross_cents: 90,
            rebate_cents: 0,
            collected_cents: 90,
          },
        ],
      },
    ]);
    expect(cart.goods_cents).toBe(3500);
    expect(cart.gross_cents).toBe(265);
    expect(cart.rebate_cents).toBe(0);
    expect(cart.tax_cents).toBe(265);
    expect(cart.total_cents).toBe(3765);
    expect(cart.components).toEqual([
      {
        kind: "GST",
        jurisdiction: "CA",
        rate_tenths_bp: 5000,
        base_cents: 3500,
        gross_cents: 175,
        rebate_cents: 0,
        collected_cents: 175,
      },
      {
        kind: "PST",
        jurisdiction: "SK",
        rate_tenths_bp: 6000,
        base_cents: 1500,
        gross_cents: 90,
        rebate_cents: 0,
        collected_cents: 90,
      },
    ]);
  });

  it("keeps gross minus rebate equal to collected on a one-cent NS rebate", () => {
    const cart = computeCartTax({
      destination: { province: "NS" },
      date: "2025-04-01",
      lines: [{ id: "cent", amount_cents: 10, tax_class: "book" }],
    });

    const expected_line = {
      id: "cent",
      tax_class: "book" as const,
      base_cents: 10,
      gross_cents: 1,
      rebate_cents: 0,
      collected_cents: 1,
      components: [
        {
          kind: "HST" as const,
          jurisdiction: "NS" as const,
          rate_tenths_bp: 14000,
          base_cents: 10,
          gross_cents: 1,
          rebate_cents: 0,
          collected_cents: 1,
        },
      ],
    };
    expect(cart.lines).toEqual([expected_line]);
    expect(cart.goods_cents).toBe(10);
    expect(cart.shipping_cents).toBe(0);
    expect(cart.gross_cents).toBe(1);
    expect(cart.rebate_cents).toBe(0);
    expect(cart.tax_cents).toBe(1);
    expect(cart.total_cents).toBe(11);
    expect(cart.components).toEqual(expected_line.components);
  });

  it("mirrors positive line tax for negative return amounts", () => {
    const ns_rule = taxRuleFor("NS", "2025-06-01");
    expect(
      computeLineTax({ amount_cents: -2000, tax_class: "book", rule: ns_rule }),
    ).toEqual({
      tax_class: "book",
      base_cents: -2000,
      gross_cents: -280,
      rebate_cents: -180,
      collected_cents: -100,
      components: [
        {
          kind: "HST",
          jurisdiction: "NS",
          rate_tenths_bp: 14000,
          base_cents: -2000,
          gross_cents: -280,
          rebate_cents: -180,
          collected_cents: -100,
        },
      ],
    });
    expect(
      computeLineTax({
        amount_cents: -2000,
        tax_class: "standard",
        rule: ns_rule,
      }),
    ).toEqual({
      tax_class: "standard",
      base_cents: -2000,
      gross_cents: -280,
      rebate_cents: 0,
      collected_cents: -280,
      components: [
        {
          kind: "HST",
          jurisdiction: "NS",
          rate_tenths_bp: 14000,
          base_cents: -2000,
          gross_cents: -280,
          rebate_cents: 0,
          collected_cents: -280,
        },
      ],
    });
    const qc_rule = taxRuleFor("QC", "2025-06-01");
    expect(
      computeLineTax({ amount_cents: -1999, tax_class: "book", rule: qc_rule }),
    ).toEqual({
      tax_class: "book",
      base_cents: -1999,
      gross_cents: -100,
      rebate_cents: 0,
      collected_cents: -100,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: -1999,
          gross_cents: -100,
          rebate_cents: 0,
          collected_cents: -100,
        },
      ],
    });
  });

  it("mirrors a positive BC mixed cart on a return cart", () => {
    const cart = computeCartTax({
      destination: { province: "BC" },
      date: "2025-06-01",
      lines: [
        { id: "book", amount_cents: -1500, tax_class: "book" },
        { id: "gift", amount_cents: -2500, tax_class: "standard" },
      ],
    });

    expect(cart.lines).toEqual([
      {
        id: "book",
        tax_class: "book",
        base_cents: -1500,
        gross_cents: -75,
        rebate_cents: 0,
        collected_cents: -75,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: -1500,
            gross_cents: -75,
            rebate_cents: 0,
            collected_cents: -75,
          },
        ],
      },
      {
        id: "gift",
        tax_class: "standard",
        base_cents: -2500,
        gross_cents: -300,
        rebate_cents: 0,
        collected_cents: -300,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: -2500,
            gross_cents: -125,
            rebate_cents: 0,
            collected_cents: -125,
          },
          {
            kind: "PST",
            jurisdiction: "BC",
            rate_tenths_bp: 7000,
            base_cents: -2500,
            gross_cents: -175,
            rebate_cents: 0,
            collected_cents: -175,
          },
        ],
      },
    ]);
    expect(cart.goods_cents).toBe(-4000);
    expect(cart.shipping_cents).toBe(0);
    expect(cart.gross_cents).toBe(-375);
    expect(cart.rebate_cents).toBe(0);
    expect(cart.tax_cents).toBe(-375);
    expect(cart.total_cents).toBe(-4375);
    expect(cart.components).toEqual([
      {
        kind: "GST",
        jurisdiction: "CA",
        rate_tenths_bp: 5000,
        base_cents: -4000,
        gross_cents: -200,
        rebate_cents: 0,
        collected_cents: -200,
      },
      {
        kind: "PST",
        jurisdiction: "BC",
        rate_tenths_bp: 7000,
        base_cents: -2500,
        gross_cents: -175,
        rebate_cents: 0,
        collected_cents: -175,
      },
    ]);
  });

  it("allocates shipping proportionally to goods classes in NS by default", () => {
    const cart = computeCartTax({
      destination: { province: "NS" },
      date: "2025-06-01",
      lines: [
        { id: "book", amount_cents: 1000, tax_class: "book" },
        { id: "gift", amount_cents: 3000, tax_class: "standard" },
      ],
      shipping_cents: 400,
    });

    expect(cart.lines).toEqual([
      {
        id: "book",
        tax_class: "book",
        base_cents: 1000,
        gross_cents: 140,
        rebate_cents: 90,
        collected_cents: 50,
        components: [
          {
            kind: "HST",
            jurisdiction: "NS",
            rate_tenths_bp: 14000,
            base_cents: 1000,
            gross_cents: 140,
            rebate_cents: 90,
            collected_cents: 50,
          },
        ],
      },
      {
        id: "gift",
        tax_class: "standard",
        base_cents: 3000,
        gross_cents: 420,
        rebate_cents: 0,
        collected_cents: 420,
        components: [
          {
            kind: "HST",
            jurisdiction: "NS",
            rate_tenths_bp: 14000,
            base_cents: 3000,
            gross_cents: 420,
            rebate_cents: 0,
            collected_cents: 420,
          },
        ],
      },
    ]);
    expect(cart.shipping).toEqual([
      {
        tax_class: "book",
        base_cents: 100,
        gross_cents: 14,
        rebate_cents: 9,
        collected_cents: 5,
        components: [
          {
            kind: "HST",
            jurisdiction: "NS",
            rate_tenths_bp: 14000,
            base_cents: 100,
            gross_cents: 14,
            rebate_cents: 9,
            collected_cents: 5,
          },
        ],
      },
      {
        tax_class: "standard",
        base_cents: 300,
        gross_cents: 42,
        rebate_cents: 0,
        collected_cents: 42,
        components: [
          {
            kind: "HST",
            jurisdiction: "NS",
            rate_tenths_bp: 14000,
            base_cents: 300,
            gross_cents: 42,
            rebate_cents: 0,
            collected_cents: 42,
          },
        ],
      },
    ]);
    expect(cart.goods_cents).toBe(4000);
    expect(cart.shipping_cents).toBe(400);
    expect(cart.gross_cents).toBe(616);
    expect(cart.rebate_cents).toBe(99);
    expect(cart.tax_cents).toBe(517);
    expect(cart.total_cents).toBe(4917);
    expect(cart.components).toEqual([
      {
        kind: "HST",
        jurisdiction: "NS",
        rate_tenths_bp: 14000,
        base_cents: 4400,
        gross_cents: 616,
        rebate_cents: 99,
        collected_cents: 517,
      },
    ]);
  });

  it("allocates shipping proportionally in QC with largest-remainder cents", () => {
    const cart = computeCartTax({
      destination: { province: "QC" },
      date: "2025-06-01",
      lines: [
        { id: "book", amount_cents: 1000, tax_class: "book" },
        { id: "gift", amount_cents: 2000, tax_class: "standard" },
      ],
      shipping_cents: 100,
    });

    expect(cart.lines).toEqual([
      {
        id: "book",
        tax_class: "book",
        base_cents: 1000,
        gross_cents: 50,
        rebate_cents: 0,
        collected_cents: 50,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: 1000,
            gross_cents: 50,
            rebate_cents: 0,
            collected_cents: 50,
          },
        ],
      },
      {
        id: "gift",
        tax_class: "standard",
        base_cents: 2000,
        gross_cents: 300,
        rebate_cents: 0,
        collected_cents: 300,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: 2000,
            gross_cents: 100,
            rebate_cents: 0,
            collected_cents: 100,
          },
          {
            kind: "QST",
            jurisdiction: "QC",
            rate_tenths_bp: 9975,
            base_cents: 2000,
            gross_cents: 200,
            rebate_cents: 0,
            collected_cents: 200,
          },
        ],
      },
    ]);
    expect(cart.shipping).toEqual([
      {
        tax_class: "book",
        base_cents: 33,
        gross_cents: 2,
        rebate_cents: 0,
        collected_cents: 2,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: 33,
            gross_cents: 2,
            rebate_cents: 0,
            collected_cents: 2,
          },
        ],
      },
      {
        tax_class: "standard",
        base_cents: 67,
        gross_cents: 10,
        rebate_cents: 0,
        collected_cents: 10,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: 67,
            gross_cents: 3,
            rebate_cents: 0,
            collected_cents: 3,
          },
          {
            kind: "QST",
            jurisdiction: "QC",
            rate_tenths_bp: 9975,
            base_cents: 67,
            gross_cents: 7,
            rebate_cents: 0,
            collected_cents: 7,
          },
        ],
      },
    ]);
    expect(cart.goods_cents).toBe(3000);
    expect(cart.shipping_cents).toBe(100);
    expect(cart.gross_cents).toBe(362);
    expect(cart.rebate_cents).toBe(0);
    expect(cart.tax_cents).toBe(362);
    expect(cart.total_cents).toBe(3462);
    expect(cart.components).toEqual([
      {
        kind: "GST",
        jurisdiction: "CA",
        rate_tenths_bp: 5000,
        base_cents: 3100,
        gross_cents: 155,
        rebate_cents: 0,
        collected_cents: 155,
      },
      {
        kind: "QST",
        jurisdiction: "QC",
        rate_tenths_bp: 9975,
        base_cents: 2067,
        gross_cents: 207,
        rebate_cents: 0,
        collected_cents: 207,
      },
    ]);
  });

  it("orders proportional shipping shares book, standard, zero, exempt", () => {
    const cart = computeCartTax({
      destination: { province: "BC" },
      date: "2025-06-01",
      lines: [
        { id: "book", amount_cents: 1000, tax_class: "book" },
        { id: "gift", amount_cents: 1000, tax_class: "standard" },
        { id: "zero", amount_cents: 1000, tax_class: "zero" },
        { id: "exempt", amount_cents: 1000, tax_class: "exempt" },
      ],
      shipping_cents: 400,
    });

    expect(cart.shipping).toEqual([
      {
        tax_class: "book",
        base_cents: 100,
        gross_cents: 5,
        rebate_cents: 0,
        collected_cents: 5,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: 100,
            gross_cents: 5,
            rebate_cents: 0,
            collected_cents: 5,
          },
        ],
      },
      {
        tax_class: "standard",
        base_cents: 100,
        gross_cents: 12,
        rebate_cents: 0,
        collected_cents: 12,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: 100,
            gross_cents: 5,
            rebate_cents: 0,
            collected_cents: 5,
          },
          {
            kind: "PST",
            jurisdiction: "BC",
            rate_tenths_bp: 7000,
            base_cents: 100,
            gross_cents: 7,
            rebate_cents: 0,
            collected_cents: 7,
          },
        ],
      },
      {
        tax_class: "zero",
        base_cents: 100,
        gross_cents: 0,
        rebate_cents: 0,
        collected_cents: 0,
        components: [],
      },
      {
        tax_class: "exempt",
        base_cents: 100,
        gross_cents: 0,
        rebate_cents: 0,
        collected_cents: 0,
        components: [],
      },
    ]);
    expect(cart.goods_cents).toBe(4000);
    expect(cart.shipping_cents).toBe(400);
    expect(cart.gross_cents).toBe(187);
    expect(cart.rebate_cents).toBe(0);
    expect(cart.tax_cents).toBe(187);
    expect(cart.total_cents).toBe(4587);
    expect(cart.components).toEqual([
      {
        kind: "GST",
        jurisdiction: "CA",
        rate_tenths_bp: 5000,
        base_cents: 2200,
        gross_cents: 110,
        rebate_cents: 0,
        collected_cents: 110,
      },
      {
        kind: "PST",
        jurisdiction: "BC",
        rate_tenths_bp: 7000,
        base_cents: 1100,
        gross_cents: 77,
        rebate_cents: 0,
        collected_cents: 77,
      },
    ]);
  });

  it("treats standard_rated shipping as a standard line", () => {
    const cart = computeCartTax({
      destination: { province: "BC" },
      date: "2025-06-01",
      lines: [{ id: "book", amount_cents: 1000, tax_class: "book" }],
      shipping_cents: 500,
      shipping_treatment: "standard_rated",
    });

    expect(cart.lines).toEqual([
      {
        id: "book",
        tax_class: "book",
        base_cents: 1000,
        gross_cents: 50,
        rebate_cents: 0,
        collected_cents: 50,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: 1000,
            gross_cents: 50,
            rebate_cents: 0,
            collected_cents: 50,
          },
        ],
      },
    ]);
    expect(cart.shipping).toEqual([
      {
        tax_class: "standard",
        base_cents: 500,
        gross_cents: 60,
        rebate_cents: 0,
        collected_cents: 60,
        components: [
          {
            kind: "GST",
            jurisdiction: "CA",
            rate_tenths_bp: 5000,
            base_cents: 500,
            gross_cents: 25,
            rebate_cents: 0,
            collected_cents: 25,
          },
          {
            kind: "PST",
            jurisdiction: "BC",
            rate_tenths_bp: 7000,
            base_cents: 500,
            gross_cents: 35,
            rebate_cents: 0,
            collected_cents: 35,
          },
        ],
      },
    ]);
    expect(cart.goods_cents).toBe(1000);
    expect(cart.shipping_cents).toBe(500);
    expect(cart.gross_cents).toBe(110);
    expect(cart.rebate_cents).toBe(0);
    expect(cart.tax_cents).toBe(110);
    expect(cart.total_cents).toBe(1610);
    expect(cart.components).toEqual([
      {
        kind: "GST",
        jurisdiction: "CA",
        rate_tenths_bp: 5000,
        base_cents: 1500,
        gross_cents: 75,
        rebate_cents: 0,
        collected_cents: 75,
      },
      {
        kind: "PST",
        jurisdiction: "BC",
        rate_tenths_bp: 7000,
        base_cents: 500,
        gross_cents: 35,
        rebate_cents: 0,
        collected_cents: 35,
      },
    ]);
  });

  it("uses the book class for proportional shipping on a book-only cart", () => {
    const proportional = computeCartTax({
      destination: { province: "NS" },
      date: "2025-06-01",
      lines: [{ id: "book", amount_cents: 1000, tax_class: "book" }],
      shipping_cents: 100,
    });
    expect(proportional.shipping).toEqual([
      {
        tax_class: "book",
        base_cents: 100,
        gross_cents: 14,
        rebate_cents: 9,
        collected_cents: 5,
        components: [
          {
            kind: "HST",
            jurisdiction: "NS",
            rate_tenths_bp: 14000,
            base_cents: 100,
            gross_cents: 14,
            rebate_cents: 9,
            collected_cents: 5,
          },
        ],
      },
    ]);
    expect(proportional.gross_cents).toBe(154);
    expect(proportional.rebate_cents).toBe(99);
    expect(proportional.tax_cents).toBe(55);
    expect(proportional.total_cents).toBe(1155);

    const standard_rated = computeCartTax({
      destination: { province: "NS" },
      date: "2025-06-01",
      lines: [{ id: "book", amount_cents: 1000, tax_class: "book" }],
      shipping_cents: 100,
      shipping_treatment: "standard_rated",
    });
    expect(standard_rated.shipping).toEqual([
      {
        tax_class: "standard",
        base_cents: 100,
        gross_cents: 14,
        rebate_cents: 0,
        collected_cents: 14,
        components: [
          {
            kind: "HST",
            jurisdiction: "NS",
            rate_tenths_bp: 14000,
            base_cents: 100,
            gross_cents: 14,
            rebate_cents: 0,
            collected_cents: 14,
          },
        ],
      },
    ]);
    expect(standard_rated.gross_cents).toBe(154);
    expect(standard_rated.rebate_cents).toBe(90);
    expect(standard_rated.tax_cents).toBe(64);
    expect(standard_rated.total_cents).toBe(1164);
  });

  it("treats shipping as standard when there are no goods", () => {
    const cart = computeCartTax({
      destination: { province: "ON" },
      date: "2025-06-01",
      lines: [],
      shipping_cents: 500,
    });

    expect(cart.lines).toEqual([]);
    expect(cart.shipping).toEqual([
      {
        tax_class: "standard",
        base_cents: 500,
        gross_cents: 65,
        rebate_cents: 0,
        collected_cents: 65,
        components: [
          {
            kind: "HST",
            jurisdiction: "ON",
            rate_tenths_bp: 13000,
            base_cents: 500,
            gross_cents: 65,
            rebate_cents: 0,
            collected_cents: 65,
          },
        ],
      },
    ]);
    expect(cart.goods_cents).toBe(0);
    expect(cart.shipping_cents).toBe(500);
    expect(cart.gross_cents).toBe(65);
    expect(cart.rebate_cents).toBe(0);
    expect(cart.tax_cents).toBe(65);
    expect(cart.total_cents).toBe(565);
    expect(cart.components).toEqual([
      {
        kind: "HST",
        jurisdiction: "ON",
        rate_tenths_bp: 13000,
        base_cents: 500,
        gross_cents: 65,
        rebate_cents: 0,
        collected_cents: 65,
      },
    ]);
  });

  it("treats shipping as standard when goods total zero", () => {
    const cart = computeCartTax({
      destination: { province: "ON" },
      date: "2025-06-01",
      lines: [{ id: "free", amount_cents: 0, tax_class: "book" }],
      shipping_cents: 500,
    });

    expect(cart.lines).toEqual([
      {
        id: "free",
        tax_class: "book",
        base_cents: 0,
        gross_cents: 0,
        rebate_cents: 0,
        collected_cents: 0,
        components: [
          {
            kind: "HST",
            jurisdiction: "ON",
            rate_tenths_bp: 13000,
            base_cents: 0,
            gross_cents: 0,
            rebate_cents: 0,
            collected_cents: 0,
          },
        ],
      },
    ]);
    expect(cart.shipping).toEqual([
      {
        tax_class: "standard",
        base_cents: 500,
        gross_cents: 65,
        rebate_cents: 0,
        collected_cents: 65,
        components: [
          {
            kind: "HST",
            jurisdiction: "ON",
            rate_tenths_bp: 13000,
            base_cents: 500,
            gross_cents: 65,
            rebate_cents: 0,
            collected_cents: 65,
          },
        ],
      },
    ]);
    expect(cart.goods_cents).toBe(0);
    expect(cart.shipping_cents).toBe(500);
    expect(cart.gross_cents).toBe(65);
    expect(cart.tax_cents).toBe(65);
    expect(cart.total_cents).toBe(565);
    expect(cart.components).toEqual([
      {
        kind: "HST",
        jurisdiction: "ON",
        rate_tenths_bp: 13000,
        base_cents: 500,
        gross_cents: 65,
        rebate_cents: 0,
        collected_cents: 65,
      },
    ]);
  });

  it("charges no tax on exports for every tax class", () => {
    const cart = computeCartTax({
      destination: { country: "us", province: "ON" },
      date: "2025-06-01",
      lines: [
        { id: "book", amount_cents: 1000, tax_class: "book" },
        { id: "gift", amount_cents: 2000, tax_class: "standard" },
        { id: "zero", amount_cents: 3000, tax_class: "zero" },
        { id: "exempt", amount_cents: 4000, tax_class: "exempt" },
      ],
      shipping_cents: 500,
      shipping_treatment: "standard_rated",
    });

    expect(cart.jurisdiction).toBe("EXPORT");
    expect(cart.lines).toEqual([
      {
        id: "book",
        tax_class: "book",
        base_cents: 1000,
        gross_cents: 0,
        rebate_cents: 0,
        collected_cents: 0,
        components: [],
      },
      {
        id: "gift",
        tax_class: "standard",
        base_cents: 2000,
        gross_cents: 0,
        rebate_cents: 0,
        collected_cents: 0,
        components: [],
      },
      {
        id: "zero",
        tax_class: "zero",
        base_cents: 3000,
        gross_cents: 0,
        rebate_cents: 0,
        collected_cents: 0,
        components: [],
      },
      {
        id: "exempt",
        tax_class: "exempt",
        base_cents: 4000,
        gross_cents: 0,
        rebate_cents: 0,
        collected_cents: 0,
        components: [],
      },
    ]);
    expect(cart.shipping).toEqual([
      {
        tax_class: "standard",
        base_cents: 500,
        gross_cents: 0,
        rebate_cents: 0,
        collected_cents: 0,
        components: [],
      },
    ]);
    expect(cart.goods_cents).toBe(10000);
    expect(cart.shipping_cents).toBe(500);
    expect(cart.gross_cents).toBe(0);
    expect(cart.rebate_cents).toBe(0);
    expect(cart.tax_cents).toBe(0);
    expect(cart.total_cents).toBe(10500);
    expect(cart.components).toEqual([]);
  });

  it("charges no tax on a gift card cart", () => {
    const cart = computeCartTax({
      destination: { province: "ON" },
      date: "2025-06-01",
      lines: [{ id: "gift-card", amount_cents: 5000, tax_class: "zero" }],
    });

    expect(cart.lines).toEqual([
      {
        id: "gift-card",
        tax_class: "zero",
        base_cents: 5000,
        gross_cents: 0,
        rebate_cents: 0,
        collected_cents: 0,
        components: [],
      },
    ]);
    expect(cart.shipping).toEqual([]);
    expect(cart.goods_cents).toBe(5000);
    expect(cart.shipping_cents).toBe(0);
    expect(cart.gross_cents).toBe(0);
    expect(cart.rebate_cents).toBe(0);
    expect(cart.tax_cents).toBe(0);
    expect(cart.total_cents).toBe(5000);
    expect(cart.components).toEqual([]);
  });

  it("rejects proportional shipping on mixed-sign carts when shipping is non-zero", () => {
    expect(() =>
      computeCartTax({
        destination: { province: "NS" },
        date: "2025-06-01",
        lines: [
          { id: "book", amount_cents: 1000, tax_class: "book" },
          { id: "return", amount_cents: -500, tax_class: "standard" },
        ],
        shipping_cents: 100,
      }),
    ).toThrowError(RangeError);
  });

  it("allows mixed-sign carts when shipping is zero", () => {
    const cart = computeCartTax({
      destination: { province: "NS" },
      date: "2025-06-01",
      lines: [
        { id: "book", amount_cents: 1000, tax_class: "book" },
        { id: "return", amount_cents: -500, tax_class: "standard" },
      ],
    });

    expect(cart.shipping).toEqual([]);
    expect(cart.goods_cents).toBe(500);
    expect(cart.shipping_cents).toBe(0);
    expect(cart.gross_cents).toBe(70);
    expect(cart.rebate_cents).toBe(90);
    expect(cart.tax_cents).toBe(-20);
    expect(cart.total_cents).toBe(480);
    expect(cart.components).toEqual([
      {
        kind: "HST",
        jurisdiction: "NS",
        rate_tenths_bp: 14000,
        base_cents: 500,
        gross_cents: 70,
        rebate_cents: 90,
        collected_cents: -20,
      },
    ]);
  });

  it("throws instead of returning totals beyond the safe-integer range", () => {
    const line = (id: string, amount_cents: number) =>
      ({ id, amount_cents, tax_class: "standard" }) as const;
    expect(() =>
      computeCartTax({
        destination: { province: "ON" },
        date: "2025-06-01",
        lines: [line("a", 9_007_199_254_740_990)],
      }),
    ).toThrow(RangeError);
    expect(() =>
      computeCartTax({
        destination: { province: "AB" },
        date: "2025-06-01",
        lines: [line("a", 5_000_000_000_000_001), line("b", 5_000_000_000_000_000)],
      }),
    ).toThrow(RangeError);
  });

  it("rejects negative shipping", () => {
    expect(() =>
      computeCartTax({
        destination: { province: "ON" },
        date: "2025-06-01",
        lines: [],
        shipping_cents: -1,
      }),
    ).toThrowError(RangeError);
  });

  it("rejects an unknown shipping treatment", () => {
    const treatment = "weird" as ShippingTreatment;
    expect(() =>
      computeCartTax({
        destination: { province: "ON" },
        date: "2025-06-01",
        lines: [],
        shipping_cents: 100,
        shipping_treatment: treatment,
      }),
    ).toThrowError(RangeError);
    expect(() =>
      computeCartTax({
        destination: { province: "ON" },
        date: "2025-06-01",
        lines: [],
        shipping_cents: 0,
        shipping_treatment: treatment,
      }),
    ).toThrowError(RangeError);
  });

  it("rejects an unknown tax class at runtime", () => {
    const rule = taxRuleFor("ON", "2025-06-01");
    expect(() =>
      computeLineTax({
        amount_cents: 1000,
        tax_class: "bogus" as TaxClass,
        rule,
      }),
    ).toThrowError(RangeError);
  });

  it("aggregates components across repeated lines and shipping up to the cart totals", () => {
    const cart = computeCartTax({
      destination: { province: "BC" },
      date: "2025-06-01",
      lines: [
        { id: "book-1", amount_cents: 1000, tax_class: "book" },
        { id: "gift", amount_cents: 1000, tax_class: "standard" },
        { id: "book-2", amount_cents: 500, tax_class: "book" },
      ],
      shipping_cents: 250,
    });

    expect(cart.shipping.map((line) => line.base_cents)).toEqual([150, 100]);
    expect(cart.components).toEqual([
      {
        kind: "GST",
        jurisdiction: "CA",
        rate_tenths_bp: 5000,
        base_cents: 2750,
        gross_cents: 138,
        rebate_cents: 0,
        collected_cents: 138,
      },
      {
        kind: "PST",
        jurisdiction: "BC",
        rate_tenths_bp: 7000,
        base_cents: 1100,
        gross_cents: 77,
        rebate_cents: 0,
        collected_cents: 77,
      },
    ]);
    expect(cart.goods_cents).toBe(2500);
    expect(cart.shipping_cents).toBe(250);
    expect(cart.gross_cents).toBe(215);
    expect(cart.rebate_cents).toBe(0);
    expect(cart.tax_cents).toBe(215);
    expect(cart.total_cents).toBe(2965);
    expect(
      cart.components.reduce((sum, item) => sum + item.gross_cents, 0),
    ).toBe(cart.gross_cents);
    expect(
      cart.components.reduce((sum, item) => sum + item.rebate_cents, 0),
    ).toBe(cart.rebate_cents);
    expect(
      cart.components.reduce((sum, item) => sum + item.collected_cents, 0),
    ).toBe(cart.tax_cents);
  });
});
