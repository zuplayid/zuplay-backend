function authOk(request, env) {
  const t = request.headers.get("X-Admin-Token") || "";
  const k = env.ADMIN_API_TOKEN || "";
  if (!k || t.length !== k.length) return false;
  let r = 0;
  for (let i = 0; i < k.length; i++) {
    r |= t.charCodeAt(i) ^ k.charCodeAt(i);
  }
  return r === 0;
}

// Tanggal dalam zona waktu WIB (UTC+7)
function wibDate(col) {
  return `strftime('%Y-%m-%d', datetime(${col}, '+7 hours'))`;
}

export async function handleAdminApi(request, env, url, headers, helpers) {
  const { json } = helpers;
  const path = url.pathname;
  const method = request.method;

  const isSummary = method === "GET" && path === "/api/admin/summary";
  const isOrders = method === "GET" && path === "/api/admin/orders";

  if (!isSummary && !isOrders) return null;

  if (!authOk(request, env)) {
    return json({
      success: false,
      message: "Akses ditolak."
    }, 401, headers);
  }

  const db = env.DB;
  if (!db) {
    return json({
      success: false,
      message: "Binding D1 DB belum tersedia."
    }, 500, headers);
  }

  // Ringkasan dashboard
  if (isSummary) {
    const days = Math.min(
      Math.max(parseInt(url.searchParams.get("days") || "7", 10) || 7, 1),
      90
    );

    const counts = await db.prepare(
      "SELECT status, COUNT(*) AS n FROM orders GROUP BY status"
    ).all();

    const money = await db.prepare(`
      SELECT COALESCE(SUM(o.grand_total), 0) AS omzet,
             COALESCE(SUM(i.unit_buy_price * i.quantity), 0) AS modal
      FROM orders o
      LEFT JOIN order_items i ON i.order_id = o.id
      WHERE o.status = 'success'
    `).first();

    const today = await db.prepare(`
      SELECT COUNT(*) AS n,
             COALESCE(SUM(o.grand_total), 0) AS omzet,
             COALESCE(SUM(i.unit_buy_price * i.quantity), 0) AS modal
      FROM orders o
      LEFT JOIN order_items i ON i.order_id = o.id
      WHERE o.status = 'success'
        AND ${wibDate("o.created_at")} = strftime('%Y-%m-%d', datetime('now', '+7 hours'))
    `).first();

    const series = await db.prepare(`
      SELECT ${wibDate("o.created_at")} AS tgl,
             COUNT(*) AS pesanan,
             COALESCE(SUM(o.grand_total), 0) AS omzet,
             COALESCE(SUM(i.unit_buy_price * i.quantity), 0) AS modal
      FROM orders o
      LEFT JOIN order_items i ON i.order_id = o.id
      WHERE o.status = 'success'
        AND o.created_at >= datetime('now', ?)
      GROUP BY tgl
      ORDER BY tgl ASC
    `).bind(`-${days} days`).all();

    const by = {};
    counts.results.forEach(r => { by[r.status] = r.n; });
    const total = counts.results.reduce((a, r) => a + r.n, 0);

    return json({
      success: true,
      data: {
        total_pesanan: total,
        berhasil: by.success || 0,
        diproses: (by.processing || 0) + (by.paid || 0),
        menunggu: (by.awaiting_payment || 0) + (by.pending || 0),
        gagal:
          (by.failed || 0) + (by.cancelled || 0) +
          (by.expired || 0) + (by.refunded || 0),
        omzet: money.omzet,
        modal: money.modal,
        untung: money.omzet - money.modal,
        hari_ini: {
          pesanan: today.n,
          omzet: today.omzet,
          untung: today.omzet - today.modal
        },
        harian: series.results.map(r => ({
          tanggal: r.tgl,
          pesanan: r.pesanan,
          omzet: r.omzet,
          untung: r.omzet - r.modal
        }))
      }
    }, 200, headers);
  }

  // Daftar pesanan dengan cari dan filter
  const q = (url.searchParams.get("q") || "").trim().slice(0, 60);
  const status = (url.searchParams.get("status") || "").trim().slice(0, 30);
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const limit = Math.min(
    Math.max(parseInt(url.searchParams.get("limit") || "20", 10) || 20, 1),
    100
  );
  const offset = Math.max(
    parseInt(url.searchParams.get("offset") || "0", 10) || 0,
    0
  );

  const where = [];
  const args = [];

  if (q) {
    where.push(
      "(o.order_number LIKE ? OR i.product_name_snapshot LIKE ? OR i.target_id LIKE ?)"
    );
    const like = `%${q}%`;
    args.push(like, like, like);
  }

  if (status) {
    const groups = {
      menunggu: ["awaiting_payment", "pending"],
      diproses: ["paid", "processing"],
      berhasil: ["success"],
      gagal: ["failed", "cancelled", "expired", "refunded"]
    };
    const list = groups[status] || [status];
    where.push(`o.status IN (${list.map(() => "?").join(",")})`);
    args.push(...list);
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) {
    where.push(`${wibDate("o.created_at")} >= ?`);
    args.push(from);
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    where.push(`${wibDate("o.created_at")} <= ?`);
    args.push(to);
  }

  const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";
  const base = `
    FROM orders o
    LEFT JOIN order_items i ON i.order_id = o.id
    ${whereSql}
  `;

  const total = await db.prepare(`SELECT COUNT(*) AS n ${base}`)
    .bind(...args).first();

  const rows = await db.prepare(`
    SELECT o.order_number, o.status, o.grand_total, o.created_at,
           o.paid_at, o.completed_at,
           i.product_name_snapshot AS product,
           i.unit_buy_price AS modal,
           i.target_id, i.target_server
    ${base}
    ORDER BY o.created_at DESC
    LIMIT ? OFFSET ?
  `).bind(...args, limit, offset).all();

  return json({
    success: true,
    total: total.n,
    data: rows.results
  }, 200, headers);
}
