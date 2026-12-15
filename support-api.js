function authOk(request, env) {
  const t = request.headers.get("X-Admin-Token") || "";
  const k = env.ADMIN_API_TOKEN || "";
  if (!k || t.length !== k.length) return false;
  let r = 0;
  for (let i = 0; i < k.length; i++) r |= t.charCodeAt(i) ^ k.charCodeAt(i);
  return r === 0;
}

async function body(request) {
  const t = await request.text();
  if (t.length > 3000) return null;
  try { return JSON.parse(t); } catch { return null; }
}

export async function handleSupportApi(request, env, url, headers, helpers) {
  const { json } = helpers;
  const path = url.pathname;
  const method = request.method;
  if (path !== "/api/support" && path !== "/api/admin/tickets" && path !== "/api/admin/ticket/status") return null;
  const db = env.DB;
  if (!db) return json({ success: false, message: "Binding D1 DB belum tersedia." }, 500, headers);

  // Pelanggan kirim pertanyaan dari website (publik, dibatasi panjang teksnya)
  if (path === "/api/support" && method === "POST") {
    const b = await body(request);
    const subject = String((b && b.subject) || "").trim().slice(0, 120);
    const message = String((b && b.message) || "").trim().slice(0, 1000);
    const order = String((b && b.order_number) || "").trim().slice(0, 40);
    if (subject.length < 3 || message.length < 5) {
      return json({ success: false, message: "Isi subjek dan pesan dengan lengkap." }, 400, headers);
    }
    let orderId = null;
    if (order) {
      const o = await db.prepare("SELECT id FROM orders WHERE order_number = ?").bind(order).first();
      if (o) orderId = o.id;
    }
    await db.prepare(`
      INSERT INTO support_tickets (id, order_id, subject, message, status, priority)
      VALUES (?, ?, ?, ?, 'open', 'normal')
    `).bind(crypto.randomUUID(), orderId, subject, message).run();
    return json({ success: true, message: "Pertanyaan terkirim. Kami akan membalas secepatnya." }, 201, headers);
  }

  if (!authOk(request, env)) return json({ success: false, message: "Akses ditolak." }, 401, headers);

  // Daftar keluhan untuk admin
  if (path === "/api/admin/tickets" && method === "GET") {
    const status = (url.searchParams.get("status") || "").slice(0, 20);
    const where = ["open", "pending", "resolved", "closed"].includes(status) ? "WHERE t.status = ?" : "";
    const args = where ? [status] : [];
    const rows = await db.prepare(`
      SELECT t.id, t.subject, t.message, t.status, t.priority, t.created_at,
             o.order_number
      FROM support_tickets t
      LEFT JOIN orders o ON o.id = t.order_id
      ${where}
      ORDER BY t.created_at DESC
      LIMIT 100
    `).bind(...args).all();
    return json({ success: true, data: rows.results }, 200, headers);
  }

  // Ubah status keluhan
  if (path === "/api/admin/ticket/status" && method === "POST") {
    const b = await body(request);
    const id = String((b && b.id) || "");
    const status = String((b && b.status) || "");
    if (!["open", "pending", "resolved", "closed"].includes(status)) {
      return json({ success: false, message: "Status tidak valid." }, 400, headers);
    }
    const r = await db.prepare(
      "UPDATE support_tickets SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
    ).bind(status, id).run();
    if (!r.meta.changes) return json({ success: false, message: "Keluhan tidak ditemukan." }, 404, headers);
    return json({ success: true }, 200, headers);
  }

  return json({ success: false, message: "Metode tidak didukung." }, 405, headers);
}
