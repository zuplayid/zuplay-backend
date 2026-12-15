function authOk(request, env) {
  const t = request.headers.get("X-Admin-Token") || "";
  const k = env.ADMIN_API_TOKEN || "";
  if (!k || t.length !== k.length) return false;
  let r = 0;
  for (let i = 0; i < k.length; i++) r |= t.charCodeAt(i) ^ k.charCodeAt(i);
  return r === 0;
}

const FORMAT = {
  day: "%Y-%m-%d",
  week: "%Y-W%W",
  month: "%Y-%m",
};

export async function handleFinanceAdmin(request, env, url, headers, helpers) {
  const { json } = helpers;
  if (url.pathname !== "/api/admin/finance" || request.method !== "GET") return null;

  if (!authOk(request, env)) {
    return json({ success: false, message: "Akses ditolak." }, 401, headers);
  }

  const periode = FORMAT[url.searchParams.get("periode")] ? url.searchParams.get("periode") : "day";
  const fmt = FORMAT[periode];
  const jumlah = Math.min(Math.max(parseInt(url.searchParams.get("jumlah") || "30", 10) || 30, 1), 365);

  const rows = await env.DB.prepare(`
    SELECT strftime('${fmt}', datetime(o.created_at, '+7 hours')) AS periode,
           COUNT(*) AS pesanan,
           COALESCE(SUM(o.grand_total), 0) AS omzet,
           COALESCE(SUM(o.payment_fee), 0) AS biaya_bayar,
           COALESCE(SUM(i.unit_buy_price * i.quantity), 0) AS modal
    FROM orders o
    LEFT JOIN order_items i ON i.order_id = o.id
    WHERE o.status = 'success'
      AND o.created_at >= datetime('now', ?)
    GROUP BY periode
    ORDER BY periode DESC
  `).bind(`-${jumlah} days`).all();

  const refund = await env.DB.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(grand_total), 0) AS total FROM orders WHERE status = 'refunded'"
  ).first();

  const data = rows.results.map(r => ({
    periode: r.periode,
    pesanan: r.pesanan,
    omzet: r.omzet,
    modal: r.modal,
    biaya_bayar: r.biaya_bayar,
    untung_bersih: r.omzet - r.modal - r.biaya_bayar,
  }));

  return json({
    success: true,
    data: { periode, jumlah, rincian: data, refund_jumlah: refund.n, refund_total: refund.total },
  }, 200, headers);
}
