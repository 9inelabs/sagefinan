"use server";

import { revalidatePath } from "next/cache";
import { getCurrentProfile, requireRole } from "@/lib/auth/profile";
import { createAdminClient } from "@/lib/supabase/admin";
import { getAllBalances } from "@/lib/balances";
import type { Database } from "@/lib/supabase/database.types";

type AdminClient = ReturnType<typeof createAdminClient>;
export type MovementType = Database["public"]["Enums"]["movement_type"];

async function getCentralStoreDepartment(admin: AdminClient) {
  const { data, error } = await admin.from("departments").select("id, name").eq("is_central_store", true).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("No department is flagged as the central store.");
  return data;
}

// ============================================================================
// SEARCH CONTEXT — what the Purchases, Purchase order and Requisitions
// product pickers need, loaded once per day/destination and searched in the
// browser (lib/search/useInstantSearch.ts) instead of a server round trip
// per keystroke. The product names come from the cached catalogue
// (lib/catalogue); these add the stock figures.
// ============================================================================

export type PurchaseProductResult = {
  id: string;
  code: string;
  name: string;
  assignedToCentral: boolean;
  availableQty: number | null;
};

// The central store's closing figure per product it stocks, as at the day.
// A product missing from the map isn't stocked there yet (posting a purchase
// of it assigns it — see post_purchase_batch).
export async function getCentralStockContext(businessDay: string): Promise<{ balances: Record<string, number> }> {
  const profile = await getCurrentProfile();
  requireRole(profile, ["ADMIN", "STOREKEEPER"]);
  const admin = createAdminClient();
  const central = await getCentralStoreDepartment(admin);
  const rows = await getAllBalances(admin, central.id, businessDay);
  return { balances: Object.fromEntries(rows.map((r) => [r.product_id, r.closing_qty])) };
}

export type RequisitionProductResult = {
  id: string;
  code: string;
  name: string;
  assignedToDestination: boolean;
  availableQty: number | null;
};

// Central-store figures plus which products the destination stocks. A
// destination flagged stocks_products = false (e.g. a kitchen — see
// CLAUDE.md) waives the assignment gate entirely: every product is usable.
export async function getRequisitionContext(
  toDepartmentId: string,
  businessDay: string
): Promise<{ balances: Record<string, number>; assignedIds: string[]; stocksProducts: boolean }> {
  const profile = await getCurrentProfile();
  requireRole(profile, ["ADMIN", "STOREKEEPER"]);
  const admin = createAdminClient();

  const [central, destination, assignments] = await Promise.all([
    getCentralStoreDepartment(admin),
    admin.from("departments").select("stocks_products").eq("id", toDepartmentId).single(),
    admin.from("product_assignments").select("product_id").eq("department_id", toDepartmentId),
  ]);
  if (toDepartmentId === central.id) throw new Error("Requisitions cannot target the central store.");
  if (destination.error) throw new Error(destination.error.message);
  if (assignments.error) throw new Error(assignments.error.message);
  const rows = await getAllBalances(admin, central.id, businessDay);

  return {
    balances: Object.fromEntries(rows.map((r) => [r.product_id, r.closing_qty])),
    assignedIds: (assignments.data ?? []).map((a) => a.product_id),
    stocksProducts: destination.data.stocks_products,
  };
}

export async function listRequisitionDestinations() {
  const profile = await getCurrentProfile();
  requireRole(profile, ["ADMIN", "STOREKEEPER"]);

  const admin = createAdminClient();
  const { data, error } = await admin
    .from("departments")
    .select("id, name, stocks_products")
    .eq("is_active", true)
    .eq("is_central_store", false)
    .order("name");
  if (error) throw new Error(error.message);
  return (data ?? []).map((d) => ({ id: d.id, name: d.name, stocksProducts: d.stocks_products }));
}

// Only DEPARTMENT_USER profiles can be assigned to a non-central department
// (validate_profile_department enforces STOREKEEPER = central store only,
// ADMIN/AUDITOR have no department) — so this is exactly "who at that
// department could plausibly receive a delivery."
export async function listReceivers(departmentId: string) {
  const profile = await getCurrentProfile();
  requireRole(profile, ["ADMIN", "STOREKEEPER"]);

  const admin = createAdminClient();
  const { data, error } = await admin
    .from("profiles")
    .select("id, full_name")
    .eq("department_id", departmentId)
    .eq("is_active", true)
    .order("full_name");
  if (error) throw new Error(error.message);
  return data ?? [];
}

// ============================================================================
// BATCH POSTING
// ============================================================================

// A stock line (a product → quantity into the central store) or an
// unstocked line (something the system doesn't track — goat meat, diesel —
// recorded on the purchase receipt only, never stock, never a product).
export type PurchaseLineInput =
  | { productId: string; quantity: number; amount: number }
  | { description: string; quantityText: string; amount: number };

export async function postPurchaseBatch(input: {
  businessDay: string;
  supplierName: string;
  invoiceReference: string;
  lines: PurchaseLineInput[];
  purchaseOrderId?: string | null;
}) {
  const profile = await getCurrentProfile();
  requireRole(profile, ["ADMIN", "STOREKEEPER"]);

  const supplierName = input.supplierName.trim();
  if (!supplierName) throw new Error("Supplier name is required.");
  if (input.lines.length === 0) throw new Error("Add at least one item to the purchase.");
  for (const line of input.lines) {
    if ("productId" in line) {
      if (!Number.isInteger(line.quantity) || line.quantity <= 0) throw new Error("Every stock quantity must be a positive whole number.");
    } else if (!line.description.trim()) {
      throw new Error("Every item needs a description.");
    }
    if (!Number.isFinite(line.amount) || line.amount < 0) throw new Error("Every line needs the amount paid (zero or more).");
  }

  const admin = createAdminClient();
  const { data, error } = await admin.rpc("post_purchase_batch", {
    p_business_day: input.businessDay,
    p_supplier_name: supplierName,
    p_invoice_reference: input.invoiceReference.trim() || "",
    p_created_by: profile.id,
    p_lines: input.lines.map((l) =>
      "productId" in l
        ? { product_id: l.productId, quantity: l.quantity, amount: Math.round(l.amount * 100) / 100 }
        : { description: l.description.trim(), quantity_text: l.quantityText.trim(), amount: Math.round(l.amount * 100) / 100 }
    ),
    p_purchase_order_id: input.purchaseOrderId ?? undefined,
  });
  if (error) throw new Error(error.message);

  revalidatePath("/purchases");
  revalidatePath("/purchase-orders");
  revalidatePath("/reports");
  revalidatePath("/movements");
  revalidatePath("/");
  return { count: data?.length ?? 0 };
}

export type RequisitionLineInput = {
  productId: string;
  quantity: number;
  isOverride: boolean;
  overrideReason: string;
};

export async function postRequisitionBatch(input: {
  businessDay: string;
  toDepartmentId: string;
  receivedBy: string;
  lines: RequisitionLineInput[];
}) {
  const profile = await getCurrentProfile();
  requireRole(profile, ["ADMIN", "STOREKEEPER"]);

  if (!input.toDepartmentId) throw new Error("Destination department is required.");
  if (!input.receivedBy) throw new Error("Received by is required.");
  if (input.lines.length === 0) throw new Error("Add at least one product to the batch.");
  for (const line of input.lines) {
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
      throw new Error("Every quantity must be a positive whole number.");
    }
    if (line.isOverride && !line.overrideReason.trim()) {
      throw new Error("An override reason is required for every overridden line.");
    }
  }

  const admin = createAdminClient();
  const { data, error } = await admin.rpc("post_requisition_batch", {
    p_business_day: input.businessDay,
    p_to_department_id: input.toDepartmentId,
    p_received_by: input.receivedBy,
    p_created_by: profile.id,
    p_lines: input.lines.map((l) => ({
      product_id: l.productId,
      quantity: l.quantity,
      is_override: l.isOverride,
      override_reason: l.isOverride ? l.overrideReason.trim() : "",
    })),
  });
  if (error) throw new Error(error.message);

  revalidatePath("/requisitions");
  revalidatePath("/movements");
  revalidatePath("/");
  return { count: data?.length ?? 0 };
}

export async function reverseMovement(movementId: string, reason: string) {
  const profile = await getCurrentProfile();
  requireRole(profile, ["ADMIN", "STOREKEEPER"]);

  const trimmed = reason.trim();
  if (!trimmed) throw new Error("A reason is required to reverse a movement.");

  const admin = createAdminClient();

  // Both rules already exist as display-only logic on the detail page's own
  // canReverse — post_movement_reversal itself doesn't enforce either, so
  // re-checked here rather than trusting the UI never gets a second entry
  // point (which this movements-list Reverse button now is).
  if (profile.role === "STOREKEEPER") {
    const { data: target, error: targetError } = await admin
      .from("movements")
      .select("type, from_department_id, to_department_id")
      .eq("id", movementId)
      .maybeSingle();
    if (targetError) throw new Error(targetError.message);
    if (!target) throw new Error("Movement not found.");
    if (target.type === "OPENING") throw new Error("Only an admin can reverse an opening balance.");
    if (target.type === "ADJUSTMENT") throw new Error("Only an admin can reverse a stock adjustment.");
    const touches = target.from_department_id === profile.departmentId || target.to_department_id === profile.departmentId;
    if (!touches) throw new Error("You don't have access to reverse that movement.");
  }

  const { data, error } = await admin.rpc("post_movement_reversal", {
    p_movement_id: movementId,
    p_reason: trimmed,
    p_created_by: profile.id,
  });
  if (error) throw new Error(error.message);

  revalidatePath("/movements");
  revalidatePath(`/movements/${movementId}`);
  revalidatePath("/");
  return { id: data as string };
}

// Reverses a purchase line that isn't stock (purchase_unstocked_lines) —
// appends a cancelling row, never edits or deletes the original. Same roles
// as reversing a purchase movement: every purchase belongs to the central
// store, which is the storekeeper's own department. No business-day lock
// applies: these lines belong to no department, so no count session covers
// them.
export async function reverseUnstockedPurchaseLine(lineId: string, reason: string) {
  const profile = await getCurrentProfile();
  requireRole(profile, ["ADMIN", "STOREKEEPER"]);

  const trimmed = reason.trim();
  if (!trimmed) throw new Error("A reason is required to reverse a purchase line.");

  const admin = createAdminClient();
  const { data, error } = await admin.rpc("reverse_unstocked_purchase_line", {
    p_id: lineId,
    p_reason: trimmed,
    p_created_by: profile.id,
  });
  if (error) throw new Error(error.message);

  revalidatePath("/reports");
  revalidatePath("/reports/purchases");
  revalidatePath("/reports/receipt");
  revalidatePath("/purchase-orders");
  return { id: data as string };
}

// ============================================================================
// MOVEMENTS LIST / DETAIL — every role in lib/nav.ts's "movements" entry can
// read this; STOREKEEPER/DEPARTMENT_USER are scoped to movements touching
// their own department (mirrors the movements_select RLS policy from
// 20260721121600_initial_schema.sql, applied here since reads go through the
// service-role admin client, not RLS).
// ============================================================================

const MOVEMENTS_PAGE_SIZE = 50;

export type MovementFilters = {
  type?: MovementType;
  departmentId?: string;
  businessDayFrom?: string;
  businessDayTo?: string;
  q?: string;
  overrideOnly?: boolean;
};

export type MovementRow = {
  id: string;
  businessDay: string;
  createdAt: string;
  type: MovementType;
  productCode: string;
  productName: string;
  fromDepartmentName: string | null;
  toDepartmentName: string | null;
  quantity: number;
  createdByName: string;
  receivedByName: string | null;
  isOverride: boolean;
  isReversal: boolean;
  isReversed: boolean;
  amount: number | null;
  adjustmentCategory: string | null;
  purchaseOrderId: string | null;
};

type MovementsDetailRow = Database["public"]["Views"]["movements_detail"]["Row"];

function toMovementRow(m: MovementsDetailRow): MovementRow {
  return {
    id: m.id!,
    businessDay: m.business_day!,
    createdAt: m.created_at!,
    type: m.type!,
    productCode: m.product_code!,
    productName: m.product_name!,
    fromDepartmentName: m.from_department_name,
    toDepartmentName: m.to_department_name,
    quantity: m.quantity!,
    createdByName: m.created_by_name!,
    receivedByName: m.received_by_name,
    isOverride: m.is_override ?? false,
    isReversal: m.reversal_of_movement_id != null,
    isReversed: m.reversed_by_movement_id != null,
    amount: m.amount,
    adjustmentCategory: m.adjustment_category,
    purchaseOrderId: m.purchase_order_id,
  };
}

type CurrentProfile = Awaited<ReturnType<typeof getCurrentProfile>>;

// Supabase-js's PostgrestFilterBuilder type doesn't factor cleanly through a
// shared helper across two different starting queries (paginated list vs.
// uncapped export), so this deliberately types loosely and lets each call
// site's own query construction carry the real type.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function applyMovementScope(query: any, profile: CurrentProfile, filters: MovementFilters): any {
  let q = query;
  if (profile.role === "STOREKEEPER") {
    if (!profile.departmentId) return null;
    q = q.or(`from_department_id.eq.${profile.departmentId},to_department_id.eq.${profile.departmentId}`);
  }
  if (filters.type) q = q.eq("type", filters.type);
  if (filters.departmentId) {
    q = q.or(`from_department_id.eq.${filters.departmentId},to_department_id.eq.${filters.departmentId}`);
  }
  if (filters.businessDayFrom) q = q.gte("business_day", filters.businessDayFrom);
  if (filters.businessDayTo) q = q.lte("business_day", filters.businessDayTo);
  if (filters.q?.trim()) {
    const trimmed = filters.q.trim();
    q = q.or(`product_code.ilike.%${trimmed}%,product_name.ilike.%${trimmed}%`);
  }
  if (filters.overrideOnly) q = q.eq("is_override", true);
  return q;
}

export async function listMovements(
  filters: MovementFilters,
  page: number
): Promise<{ rows: MovementRow[]; totalCount: number; page: number; totalPages: number }> {
  const profile = await getCurrentProfile();
  requireRole(profile, ["ADMIN", "AUDITOR", "STOREKEEPER"]);
  const admin = createAdminClient();

  const base = admin.from("movements_detail").select("*", { count: "exact" });
  const scoped = applyMovementScope(base, profile, filters);
  if (!scoped) return { rows: [], totalCount: 0, page: 1, totalPages: 1 };

  const safePage = Math.max(1, page);
  const from = (safePage - 1) * MOVEMENTS_PAGE_SIZE;
  const { data, count, error } = await scoped
    .order("created_at", { ascending: false })
    .range(from, from + MOVEMENTS_PAGE_SIZE - 1);
  if (error) throw new Error(error.message);

  const totalCount = count ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / MOVEMENTS_PAGE_SIZE));

  return { rows: (data ?? []).map(toMovementRow), totalCount, page: safePage, totalPages };
}

const EXPORT_ROW_CAP = 20000;

export async function listMovementsForExport(filters: MovementFilters): Promise<MovementRow[]> {
  const profile = await getCurrentProfile();
  requireRole(profile, ["ADMIN", "AUDITOR", "STOREKEEPER"]);
  const admin = createAdminClient();

  const base = admin.from("movements_detail").select("*");
  const scoped = applyMovementScope(base, profile, filters);
  if (!scoped) return [];

  const { data, error } = await scoped.order("created_at", { ascending: false }).limit(EXPORT_ROW_CAP);
  if (error) throw new Error(error.message);
  return (data ?? []).map(toMovementRow);
}

export type MovementDetail = MovementRow & {
  note: string | null;
  supplierName: string | null;
  invoiceReference: string | null;
  overrideReason: string | null;
  productId: string;
  fromDepartmentId: string | null;
  toDepartmentId: string | null;
  reversalOfMovementId: string | null;
  reversedByMovementId: string | null;
};

export async function getMovementDetail(id: string): Promise<MovementDetail | null> {
  const profile = await getCurrentProfile();
  requireRole(profile, ["ADMIN", "AUDITOR", "STOREKEEPER"]);
  const admin = createAdminClient();

  const { data, error } = await admin.from("movements_detail").select("*").eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;

  if (profile.role === "STOREKEEPER") {
    const touches = data.from_department_id === profile.departmentId || data.to_department_id === profile.departmentId;
    if (!touches) return null;
  }

  return {
    ...toMovementRow(data),
    note: data.note,
    supplierName: data.supplier_name,
    invoiceReference: data.invoice_reference,
    overrideReason: data.override_reason,
    productId: data.product_id!,
    fromDepartmentId: data.from_department_id,
    toDepartmentId: data.to_department_id,
    reversalOfMovementId: data.reversal_of_movement_id,
    reversedByMovementId: data.reversed_by_movement_id,
  };
}

export async function getOverrideCount(): Promise<number> {
  const profile = await getCurrentProfile();
  requireRole(profile, ["ADMIN", "AUDITOR"]);

  const admin = createAdminClient();
  const { count, error } = await admin.from("movements").select("id", { count: "exact", head: true }).eq("is_override", true);
  if (error) throw new Error(error.message);
  return count ?? 0;
}
