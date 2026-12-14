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
  if (t.length > 4000) return null;
  try { return JSON.parse(t); } catch { return null; }
}

export async function handlePromoAdmin(request, env, url, headers, helpers) {
  const { json } = helpers;
  const path = url.pathname;
  const method = request.method;
  const rute = ["/api/admin/promos", "/api/admin/promo/create", "/api/admin/promo/toggle"];
  if (!rute.includes(path)) return null;

  if (!authOk(request, env)) {
    return json({ success: false, message: "Akses ditolak." }, 401, headers);
  }
  const db = env.DB;
  if (!db) return json({ success: false, message: "Binding D1 DB belum tersedia." }, 500, headers);

  if (path === "/api/admin/promos" && method === "GET") {
    const r = await db.prepare(`
      SELECT code, name, discount_type, discount_value, min_order_amount,
             max_discount_amount, usage_limit, usage_count, starts_at, ends_at, is_active
      FROM promos ORDER BY created_at DESC LIMIT 100
    `).all();
    return json({ success: true, data: r.results }, 200, headers);
  }

  if (path === "/api/admin/promo/create" && method === "POST") {
    const b = await body(request);
    const code = String((b && b.code) || "").trim().toUpperCase().slice(0, 40);
    const name = String((b && b.name) || "").trim().slice(0, 80);
    const tipe = b && b.discount_type === "fixed" ? "fixed" : "percent";
    const nilai = Number(b && b.discount_value);
    const minBeli = Number((b && b.min_order_amount) || 0);
    const maxDisc = b && b.max_discount_amount !== "" && b.max_discount_amount != null ? Number(b.max_discount_amount) : null;
    const kuota = b && b.usage_limit !== "" && b.usage_limit != null ? Number(b.usage_limit) : null;

    if (!/^[A-Z0-9_-]{3,40}$/.test(code)) {
      return json({ success: false, message: "Kode hanya huruf, angka, - atau _ (3-40 karakter)." }, 400, headers);
    }
    if (!name) return json({ success: false, message: "Nama promo wajib diisi." }, 400, headers);
    if (!Number.isInteger(nilai) || nilai <= 0 || (tipe === "percent" && nilai > 100)) {
      return json({ success: false, message: "Nilai diskon tidak valid." }, 400, headers);
    }
    if (!Number.isInteger(minBeli) || minBeli < 0) {
      return json({ success: false, message: "Minimal belanja tidak valid." }, 400, headers);
    }
    if (maxDisc !== null && (!Number.isInteger(maxDisc) || maxDisc < 0)) {
      return json({ success: false, message: "Maksimal diskon tidak valid." }, 400, headers);
    }
    if (kuota !== null && (!Number.isInteger(kuota) || kuota < 1)) {
      return json({ success: false, message: "Batas pemakaian tidak valid." }, 400, headers);
    }

    const ada = await db.prepare("SELECT id FROM promos WHERE code = ?").bind(code).first();
    if (ada) return json({ success: false, message: "Kode sudah dipakai." }, 409, headers);

    await db.prepare(`
      INSERT INTO promos (id, code, name, discount_type, discount_value, min_order_amount,
                          max_discount_amount, usage_limit, starts_at, ends_at, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).bind(
      crypto.randomUUID(), code, name, tipe, nilai, minBeli, maxDisc, kuota,
      b.starts_at || null, b.ends_at || null
    ).run();
    return json({ success: true, message: "Voucher dibuat." }, 201, headers);
  }

  if (path === "/api/admin/promo/toggle" && method === "POST") {
    const b = await body(request);
    const code = String((b && b.code) || "").trim();
    const aktif = b && b.active ? 1 : 0;
    const r = await db.prepare(
      "UPDATE promos SET is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE code = ?"
    ).bind(aktif, code).run();
    if (!r.meta.changes) return json({ success: false, message: "Voucher tidak ditemukan." }, 404, headers);
    return json({ success: true }, 200, headers);
  }

  return json({ success: false, message: "Metode tidak didukung." }, 405, headers);
}
