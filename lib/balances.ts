import "server-only";
import type { createAdminClient } from "@/lib/supabase/admin";

type AdminClient = ReturnType<typeof createAdminClient>;

// Every row of get_department_balance for a department and day. PostgREST
// caps one response at 1,000 rows, and the central store can stock more
// than that, so this pages through with .range(). Used by the search
// context loaders, which fetch a whole department once rather than a
// handful of products per keystroke.
export async function getAllBalances(admin: AdminClient, departmentId: string, asAtDate: string) {
  type Row = NonNullable<Awaited<ReturnType<typeof page>>["data"]>[number];
  const page = (from: number) =>
    admin.rpc("get_department_balance", { p_department_id: departmentId, p_as_at_date: asAtDate }).range(from, from + 999);
  const rows: Row[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await page(from);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}
