function authOk(request, env) {
  const t = request.headers.get("X-Admin-Token") || "";
  const k = env.ADMIN_API_TOKEN || "";
  if (!k || t.length !== k.length) return false;
  let r = 0;
  for (let i = 0; i < k.length; i++) r |= t.charCodeAt(i) ^ k.charCodeAt(i);
  return r === 0;
}

function hargaJual(modal) {
  const untung = Math.max(Math.round(modal * 0.05), 300);
  return Math.ceil((modal + untung) / 100) * 100;
}

function slugDari(teks) {
  return String(teks || "lainnya").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "lainnya";
}

export async function handleGameSync(request, env, url, headers, helpers) {
  const { json } = helpers;
  if (url.pathname !== "/api/admin/game-sync" || request.method !== "POST") return null;
  if (!authOk(request, env)) return json({ success: false, message: "Akses ditolak." }, 401, headers);

  const db = env.DB;
  const offset = Math.max(parseInt(url.searchParams.get("offset") || "0", 10) || 0, 0);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "40", 10) || 40, 1), 40);

  const total = await db.prepare(`
    SELECT COUNT(*) AS n FROM provider_products
    WHERE json_extract(raw_metadata, '$.kategori') = 'Game' AND is_active = 1 AND provider_cost_price > 0
  `).first();

  const rows = await db.prepare(`
    SELECT provider_product_code AS kode, provider_product_name AS nama,
           provider_cost_price AS modal, json_extract(raw_metadata, '$.operator') AS operator
    FROM provider_products
    WHERE json_extract(raw_metadata, '$.kategori') = 'Game' AND is_active = 1 AND provider_cost_price > 0
    ORDER BY provider_product_code
    LIMIT ? OFFSET ?
  `).bind(limit, offset).all();

  let diproses = 0, dilewati = 0;

  for (const r of rows.results) {
    const kode = ("pp-" + r.kode).slice(0, 80);
    const ada = await db.prepare(
      "SELECT id FROM products WHERE provider_product_code = ? OR code = ? LIMIT 1"
    ).bind(r.kode, kode).first();
    if (ada) { dilewati++; continue; }

    const op = String(r.operator || "LAINNYA").trim();
    const slug = slugDari(op);

    let game = await db.prepare(
      "SELECT id FROM games WHERE slug = ? OR UPPER(name) = ? LIMIT 1"
    ).bind(slug, op.toUpperCase()).first();

    if (!game) {
      await db.prepare(`
        INSERT INTO games (id, slug, name, service_type, is_active)
        VALUES (?, ?, ?, 'game', 1)
        ON CONFLICT(slug) DO NOTHING
      `).bind(crypto.randomUUID(), slug, op.toUpperCase()).run();
      game = await db.prepare("SELECT id FROM games WHERE slug = ?").bind(slug).first();
    }
    if (!game) { dilewati++; continue; }

    const productId = crypto.randomUUID();
    await db.prepare(`
      INSERT INTO products (id, game_id, product_type, name, code, operator_name, provider_product_code, is_active)
      VALUES (?, ?, 'game_topup', ?, ?, ?, ?, 1)
    `).bind(productId, game.id, String(r.nama).slice(0, 120), kode, op, r.kode).run();

    await db.prepare(`
      INSERT INTO product_prices (id, product_id, buy_price, sell_price, customer_fee, is_active)
      VALUES (?, ?, ?, ?, 0, 1)
    `).bind(crypto.randomUUID(), productId, r.modal, hargaJual(Number(r.modal))).run();

    diproses++;
  }

  const next = offset + rows.results.length;
  return json({
    success: true,
    data: { diproses, dilewati, total: total.n, next, done: next >= total.n }
  }, 200, headers);
}
