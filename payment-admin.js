function authOk(request, env) {
  const t = request.headers.get("X-Admin-Token") || "";
  const k = env.ADMIN_API_TOKEN || "";
  if (!k || t.length !== k.length) return false;
  let r = 0;
  for (let i = 0; i < k.length; i++) r |= t.charCodeAt(i) ^ k.charCodeAt(i);
  return r === 0;
}

export async function handlePaymentAdmin(request, env, url, headers, helpers) {
  const { json } = helpers;
  if (url.pathname !== "/api/admin/payments" || request.method !== "GET") return null;

  if (!authOk(request, env)) {
    return json({ success: false, message: "Akses ditolak." }, 401, headers);
  }

  const status = (url.searchParams.get("status") || "").slice(0, 20);
  const q = (url.searchParams.get("q") || "").trim().slice(0, 60);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "30", 10) || 30, 1), 100);

  const where = [];
  const args = [];
  if (["pending", "paid", "failed", "expired", "refunded"].includes(status)) {
    where.push("p.status = ?");
    args.push(status);
  }
  if (q) {
    where.push("(o.order_number LIKE ? OR p.provider_reference LIKE ?)");
    args.push(`%${q}%`, `%${q}%`);
  }
  const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";

  const rows = await env.DB.prepare(`
    SELECT p.id, o.order_number, p.payment_method, p.amount, p.status,
           p.provider_reference, p.paid_at, p.created_at
    FROM payments p
    JOIN orders o ON o.id = p.order_id
    ${whereSql}
    ORDER BY p.created_at DESC
    LIMIT ?
  `).bind(...args, limit).all();

  return json({ success: true, data: rows.results }, 200, headers);
}
