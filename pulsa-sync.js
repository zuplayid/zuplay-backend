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
  const rows = await db.prepare(`
    SELECT provider_product_code AS kode, provider_product_name AS nama,
           provider_cost_price AS modal,
           json_extract(raw_metadata, '$.kategori') AS kategori,
           json_extract(raw_metadata, '$.operator') AS operator
    FROM provider_products
    WHERE json_extract(raw_metadata, '$.kategori') IN ('Pulsa', 'Data')
      AND provider_cost_price > 0 AND is_active = 1
  `).all();

  let katalog = 0, produk = 0;
  const kenal = new Set();

  for (const r of rows.results) {
    const op = String(r.operator || "Lainnya").trim();
    const slug = ("pulsa-" + op.toLowerCase().replace(/[^a-z0-9]+/g, "-")).replace(/-+$/, "");
    const jenis = JENIS[r.kategori];

    if (!kenal.has(slug)) {
      kenal.add(slug);
      await db.prepare(`
        INSERT INTO games (id, slug, name, service_type, is_active)
        VALUES (?, ?, ?, 'voucher', 1)
        ON CONFLICT(slug) DO UPDATE SET name = excluded.name, is_active = 1, updated_at = CURRENT_TIMESTAMP
      `).bind(crypto.randomUUID(), slug, op.toUpperCase()).run();
      katalog++;
    }

    const game = await db.prepare("SELECT id FROM games WHERE slug = ?").bind(slug).first();
    const kode = ("pp-" + r.kode).slice(0, 80);
    const harga = hargaJual(Number(r.modal));

    const ada = await db.prepare("SELECT id FROM products WHERE code = ?").bind(kode).first();
    if (ada) {
      await db.prepare(`
        UPDATE products SET name = ?, is_active = 1, updated_at = CURRENT_TIMESTAMP WHERE code = ?
      `).bind(String(r.nama).slice(0, 120), kode).run();
    } else {
      await db.prepare(`
        INSERT INTO products (id, game_id, product_type, name, code, operator_name, provider_product_code, is_active)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      `).bind(crypto.randomUUID(), game.id, jenis, String(r.nama).slice(0, 120), kode, op, r.kode).run();
      await db.prepare(`
        INSERT INTO product_prices (id, product_id, buy_price, sell_price, customer_fee, is_active)
        SELECT lower(hex(randomblob(16))), p.id, ?, ?, 0, 1 FROM products p WHERE p.code = ?
      `).bind(r.modal, harga, kode).run();
    }
    produk++;
  }

  return json({ success: true, data: { katalog, produk } }, 200, headers);
}
