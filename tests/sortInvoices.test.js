import { describe, it, expect } from "vitest";
import { sortInvoices, groupBySupplier } from "../src/utils/sortInvoices.js";

const inv = (id, o) => ({ id, supplier: "A", amount: 0, status: "Unpaid", ...o });
const ids = (list) => list.map((i) => i.id);

const data = [
  inv(1, { supplier: "בזק", amount: 300, dueDate: "2026-03-10", invoiceDate: "2026-02-01", status: "Paid", invoiceNo: "10" }),
  inv(2, { supplier: "Amazon", amount: 50, dueDate: "2026-01-05", invoiceDate: "2026-01-01", status: "Overdue", invoiceNo: "9", sync_source: "gmail" }),
  inv(3, { supplier: "Zara", amount: 1200, dueDate: null, invoiceDate: "2026-03-01", status: "Unpaid", invoiceNo: null }),
  inv(4, { supplier: "Amazon", amount: 700, dueDate: "2026-02-20", invoiceDate: null, status: "Credit", invoiceNo: "100" }),
];

describe("sortInvoices", () => {
  it("returns original order with no key and does not mutate input", () => {
    const copy = [...data];
    expect(ids(sortInvoices(data, null))).toEqual([1, 2, 3, 4]);
    sortInvoices(data, "amount", "desc");
    expect(data).toEqual(copy);
  });

  it("sorts by amount both directions", () => {
    expect(ids(sortInvoices(data, "amount", "asc"))).toEqual([2, 1, 4, 3]);
    expect(ids(sortInvoices(data, "amount", "desc"))).toEqual([3, 4, 1, 2]);
  });

  it("keeps blank dates last in both directions", () => {
    expect(ids(sortInvoices(data, "dueDate", "asc"))).toEqual([2, 4, 1, 3]);
    expect(ids(sortInvoices(data, "dueDate", "desc"))).toEqual([1, 4, 2, 3]);
    expect(ids(sortInvoices(data, "invoiceDate", "asc")).at(-1)).toBe(4);
  });

  it("sorts status by urgency", () => {
    expect(ids(sortInvoices(data, "status", "asc"))).toEqual([2, 3, 4, 1]);
  });

  it("sorts invoice numbers numerically, blanks last", () => {
    expect(ids(sortInvoices(data, "invoiceNo", "asc"))).toEqual([2, 1, 4, 3]);
  });

  it("sorts by upload time, newest first, blanks last", () => {
    const up = [
      inv(1, { created_at: "2026-11-01T10:00:00+00:00" }),
      inv(2, { created_at: null }),
      inv(3, { created_at: "2026-12-02T09:30:00.123456+00:00" }),
      inv(4, { created_at: "2026-12-02T09:29:59+00:00" }),
    ];
    expect(ids(sortInvoices(up, "uploaded", "desc"))).toEqual([3, 4, 1, 2]);
    expect(ids(sortInvoices(up, "uploaded", "asc"))).toEqual([1, 4, 3, 2]);
  });

  it("treats missing source as manual", () => {
    expect(ids(sortInvoices(data, "source", "asc"))).toEqual([2, 4, 1, 3]);
  });
});

describe("groupBySupplier", () => {
  it("is alphabetical with no sort", () => {
    const latin = data.filter((i) => i.supplier !== "בזק");
    expect(groupBySupplier(latin, null).map(([s]) => s)).toEqual(["Amazon", "Zara"]);
  });
  it("orders groups by total when sorting by amount", () => {
    const sorted = sortInvoices(data, "amount", "desc");
    expect(groupBySupplier(sorted, "amount", "desc").map(([s]) => s)).toEqual(["Zara", "Amazon", "בזק"]);
  });
  it("follows first-appearance order for other keys", () => {
    const sorted = sortInvoices(data, "dueDate", "asc");
    expect(groupBySupplier(sorted, "dueDate", "asc").map(([s]) => s)).toEqual(["Amazon", "בזק", "Zara"]);
  });
});

describe("groupBySupplier — merged with supplier grouping + currency", () => {
  it("groups by a custom name (matched saved supplier), so OCR spelling variants stay together", () => {
    const list = [
      { id: "1", supplier: "אילנס שיווק", supplierGroup: "אילנס שיווק והפצה", amount: 10 },
      { id: "2", supplier: 'אילנס שיווק והפצה בע"מ', supplierGroup: "אילנס שיווק והפצה", amount: 20 },
    ];
    const groups = groupBySupplier(list, null, "asc", (i) => i.supplierGroup || i.supplier);
    expect(groups).toHaveLength(1);
    expect(groups[0][0]).toBe("אילנס שיווק והפצה");
  });
  it("amount sort orders groups by their ₪ total — foreign invoices are not summed as shekels", () => {
    const list = [
      { id: "a", supplier: "Canva", amount: 5000, currency: "USD" },
      { id: "b", supplier: "Tnuva", amount: 100 },
    ];
    expect(groupBySupplier(list, "amount", "desc").map(([n]) => n)).toEqual(["Tnuva", "Canva"]);
  });
});
