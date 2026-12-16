function authOk(request, env) {
  const t = request.headers.get("X-Admin-Token") || "";
  const k = env.ADMIN_API_TOKEN || "";
  if (!k || t.length !== k.length) return false;
  let r = 0;
  for (let i = 0; i < k.length; i++) r |= t.charCodeAt(i) ^ k.charCodeAt(i);
  return r === 0;
}

const JENIS = { Pulsa: "pulsa", Data: "kuota" };

function hargaJual(modal) {
  const untung = Math.max(Math.round(modal * 0.05), 300);
  return Math.ceil((modal + untung) / 100) * 100;
}

export async function handlePulsaSync(request, env, url, headers, helpers) {
  const { json } = helpers;
  if (url.pathname !== "/api/admin/pulsa-sync" || request.method !== "POST") return null;
  if (!authOk(request, env)) return json({ success: false, message: "Akses ditolak." }, 401, headers);

  const db = env.DB;
  const offset = Math.max(parseInt(url.searchParams.get("offset") || "0", 10) || 0, 0);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "60", 10) || 60, 1), 60);

  const total = await db.prepare(`
    SELECT COUNT(*) AS n FROM provider_products
    WHERE json_extract(raw_metadata, '$.kategori') IN ('Pulsa', 'Data')
      AND provider_cost_price > 0 AND is_active = 1
  `).first();

  const rows = await db.prepare(`
    SELECT provider_product_code AS kode, provider_product_name AS nama,
           provider_cost_price AS modal,
           json_extract(raw_metadata, '$.kategori') AS kategori,
           json_extract(raw_metadata, '$.operator') AS operator
    FROM provider_products
    WHERE json_extract(raw_metadata, '$.kategori') IN ('Pulsa', 'Data')
      AND provider_cost_price > 0 AND is_active = 1
    ORDER BY provider_product_code
    LIMIT ? OFFSET ?
  `).bind(limit, offset).all();

  let produk = 0;
  for (const r of rows.results) {
    const op = String(r.operator || "Lainnya").trim();
    const slug = ("pulsa-" + op.toLowerCase().replace(/[^a-z0-9]+/g, "-")).replace(/-+$/, "");
    const jenis = JENIS[r.kategori] || "pulsa";

    await db.prepare(`
      INSERT INTO games (id, slug, name, service_type, is_active)
      VALUES (?, ?, ?, 'voucher', 1)
      ON CONFLICT(slug) DO UPDATE SET is_active = 1, updated_at = CURRENT_TIMESTAMP
    `).bind(crypto.randomUUID(), slug, op.toUpperCase()).run();

    const game = await db.prepare("SELECT id FROM games WHERE slug = ?").bind(slug).first();
    const kode = ("pp-" + r.kode).slice(0, 80);
    const ada = await db.prepare("SELECT id FROM products WHERE code = ?").bind(kode).first();

    if (ada) {
      await db.prepare(
        "UPDATE products SET name = ?, is_active = 1, updated_at = CURRENT_TIMESTAMP WHERE code = ?"
      ).bind(String(r.nama).slice(0, 120), kode).run();
    } else {
      await db.prepare(`
        INSERT INTO products (id, game_id, product_type, name, code, operator_name, provider_product_code, is_active)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      `).bind(crypto.randomUUID(), game.id, jenis, String(r.nama).slice(0, 120), kode, op, r.kode).run();
      await db.prepare(`
        INSERT INTO product_prices (id, product_id, buy_price, sell_price, customer_fee, is_active)
        SELECT lower(hex(randomblob(16))), p.id, ?, ?, 0, 1 FROM products p WHERE p.code = ?
      `).bind(r.modal, hargaJual(Number(r.modal)), kode).run();
    }
    produk++;
  }

  const next = offset + rows.results.length;
  return json({
    success: true,
    data: { diproses: produk, total: total.n, next, done: next >= total.n }
  }, 200, headers);
}
