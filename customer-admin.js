function authOk(request, env) {
  const t = request.headers.get("X-Admin-Token") || "";
  const k = env.ADMIN_API_TOKEN || "";
  if (!k || t.length !== k.length) return false;
  let r = 0;
  for (let i = 0; i < k.length; i++) r |= t.charCodeAt(i) ^ k.charCodeAt(i);
  return r === 0;
}

export async function handleCustomerAdmin(request, env, url, headers, helpers) {
  const { json } = helpers;
  if (request.method !== "GET") return null;
  if (url.pathname !== "/api/admin/customers" && url.pathname !== "/api/admin/customer") return null;

  if (!authOk(request, env)) {
    return json({ success: false, message: "Akses ditolak." }, 401, headers);
  }
  const db = env.DB;

  // Daftar pelanggan (dikelompokkan per ID pemain + server)
  if (url.pathname === "/api/admin/customers") {
    const q = (url.searchParams.get("q") || "").trim().slice(0, 60);
    const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "50", 10) || 50, 1), 200);
    const where = q ? "WHERE i.target_id LIKE ?" : "";
    const args = q ? [`%${q}%`] : [];

    const rows = await db.prepare(`
      SELECT i.target_id, i.target_server,
             COUNT(DISTINCT o.id) AS pesanan,
             SUM(CASE WHEN o.status = 'success' THEN 1 ELSE 0 END) AS berhasil,
             COALESCE(SUM(CASE WHEN o.status = 'success' THEN o.grand_total ELSE 0 END), 0) AS total_belanja,
             MAX(o.created_at) AS terakhir
      FROM order_items i
      JOIN orders o ON o.id = i.order_id
      ${where}
      GROUP BY i.target_id, i.target_server
      ORDER BY total_belanja DESC, terakhir DESC
      LIMIT ?
    `).bind(...args, limit).all();

    return json({ success: true, data: rows.results }, 200, headers);
  }

  // Riwayat satu pelanggan
  const id = (url.searchParams.get("id") || "").trim().slice(0, 30);
  const server = (url.searchParams.get("server") || "").trim().slice(0, 10);
  if (!id) return json({ success: false, message: "Parameter id wajib diisi." }, 400, headers);

  const rows = await db.prepare(`
    SELECT o.order_number, o.status, o.grand_total, o.created_at,
           i.product_name_snapshot AS product
    FROM order_items i
    JOIN orders o ON o.id = i.order_id
    WHERE i.target_id = ? AND COALESCE(i.target_server, '') = ?
    ORDER BY o.created_at DESC
    LIMIT 100
  `).bind(id, server).all();

  return json({ success: true, data: rows.results }, 200, headers);
}
