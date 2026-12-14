"use server";

import { getCurrentProfile } from "@/lib/auth/profile";
import { createAdminClient } from "@/lib/supabase/admin";

export type CatalogueProduct = { id: string; code: string; name: string };

// Every active product's id, code and name — what the browser caches so
// product search boxes filter instantly (lib/catalogue/useProductCatalogue.ts).
// Names and codes only: stock figures and prices come from each screen's own
// role-checked context loader. Any signed-in user may read it.
export async function getProductCatalogue(): Promise<CatalogueProduct[]> {
  await getCurrentProfile();
  const admin = createAdminClient();
  const out: CatalogueProduct[] = [];
  // PostgREST caps a response at 1,000 rows; page through in case the
  // catalogue grows past that.
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin
      .from("products")
      .select("id, code, name")
      .eq("is_active", true)
      .order("name")
      .range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return out;
}
