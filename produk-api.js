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

function angka(v, def, min, max) {
  const n = parseInt(v || String(def), 10);
  return Math.min(Math.max(Number.isFinite(n) ? n : def, min), max);
}

async function bacaMargin(db) {
  const rows = await db.prepare(
    "SELECT key, value FROM zp_settings WHERE key IN ('margin_persen','untung_min')"
  ).all();
  const m = { persen: 5, min: 300 };
  rows.results.forEach(r => {
    const v = Number(r.value);
    if (!Number.isFinite(v) || v < 0) return;
    if (r.key === "margin_persen") m.persen = v;
    if (r.key === "untung_min") m.min = v;
  });
  return m;
}

// Hitung ulang harga: modal ikut HAYBI, harga manual tidak ditimpa
// Margin: pakai margin milik game (games.margin_persen) jika terisi,
// kalau kosong pakai margin global dari zp_settings
export async function repriceAll(env) {
  const db = env.DB;
  const m = await bacaMargin(db);

  const rumusUpdate = `CAST((buy_price + MAX(buy_price * COALESCE((
      SELECT g.margin_persen FROM products p
      JOIN games g ON g.id = p.game_id
      WHERE p.id = product_prices.product_id
    ), ?) / 100.0, ?) + 99) / 100 AS INTEGER) * 100`;

  await db.prepare(`
    UPDATE product_prices
    SET buy_price = c.cost
    FROM (
      SELECT p.id AS pid, pp.provider_cost_price AS cost
      FROM products p
      JOIN provider_products pp
        ON pp.provider_product_code = p.provider_product_code
       AND pp.provider_id = 'haybi'
      WHERE pp.provider_cost_price IS NOT NULL
        AND pp.provider_cost_price > 0
    ) AS c
    WHERE product_prices.product_id = c.pid
      AND product_prices.is_active = 1
  `).run();

  await db.prepare(`
    UPDATE product_prices
    SET sell_price = ${rumusUpdate}
    WHERE is_active = 1 AND is_manual = 0
  `).bind(m.persen, m.min).run();

  // Pengaman: harga manual yang jadi di bawah modal dikembalikan ke rumus
  await db.prepare(`
    UPDATE product_prices
    SET is_manual = 0,
        sell_price = ${rumusUpdate}
    WHERE is_active = 1 AND is_manual = 1 AND sell_price < buy_price
  `).bind(m.persen, m.min).run();

  await db.prepare(`
    INSERT INTO product_prices
      (id, product_id, buy_price, sell_price, customer_fee, is_active)
    SELECT lower(hex(randomblob(16))), p.id, pp.provider_cost_price,
           CAST((pp.provider_cost_price + MAX(pp.provider_cost_price * COALESCE(g.margin_persen, ?) / 100.0, ?) + 99) / 100 AS INTEGER) * 100,
           0, 1
    FROM products p
    JOIN games g ON g.id = p.game_id
    JOIN provider_products pp
      ON pp.provider_product_code = p.provider_product_code
     AND pp.provider_id = 'haybi'
    WHERE pp.provider_cost_price IS NOT NULL
      AND pp.provider_cost_price > 0
      AND NOT EXISTS (
        SELECT 1 FROM product_prices x
        WHERE x.product_id = p.id AND x.is_active = 1
      )
  `).bind(m.persen, m.min).run();
}

export async function handleProdukApi(request, env, url, headers, helpers) {
  const { json } = helpers;
  const path = url.pathname;
  const method = request.method;

  const rute = [
    "/api/admin/margin", "/api/admin/games", "/api/admin/game/toggle",
    "/api/admin/game/margin",
    "/api/admin/products", "/api/admin/price", "/api/admin/price/reset",
    "/api/admin/product/toggle"
  ];
  if (!rute.includes(path)) return null;

  if (!authOk(request, env)) {
    return json({ success: false, message: "Akses ditolak." }, 401, headers);
  }
  const db = env.DB;
  if (!db) {
    return json({ success: false, message: "Binding D1 DB belum tersedia." }, 500, headers);
  }

  if (path === "/api/admin/margin" && method === "GET") {
    return json({ success: true, data: await bacaMargin(db) }, 200, headers);
  }

  if (path === "/api/admin/margin" && method === "POST") {
    const b = await body(request);
    const persen = Number(b && b.persen);
    const min = Number(b && b.min);
    if (
      !Number.isFinite(persen) || persen < 0 || persen > 100 ||
      !Number.isFinite(min) || min < 0 || min > 1000000
    ) {
      return json({
        success: false,
        message: "Margin harus 0 sampai 100 persen, minimal untung 0 sampai 1.000.000."
      }, 400, headers);
    }
    const sql =
      "INSERT INTO zp_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP";
    await db.batch([
      db.prepare(sql).bind("margin_persen", String(persen)),
      db.prepare(sql).bind("untung_min", String(min))
    ]);
    await repriceAll(env);
    return json({ success: true, data: { persen, min } }, 200, headers);
  }

  if (path === "/api/admin/games" && method === "GET") {
    const r = await db.prepare(`
      SELECT g.slug, g.name, g.is_active, g.margin_persen, COUNT(p.id) AS produk
      FROM games g LEFT JOIN products p ON p.game_id = g.id
      GROUP BY g.id ORDER BY g.name
    `).all();
    return json({ success: true, data: r.results }, 200, headers);
  }

  if (path === "/api/admin/game/toggle" && method === "POST") {
    const b = await body(request);
    const slug = String((b && b.slug) || "");
    const aktif = b && b.active ? 1 : 0;
    const r = await db.prepare(
      "UPDATE games SET is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE slug = ?"
    ).bind(aktif, slug).run();
    if (!r.meta.changes) {
      return json({ success: false, message: "Game tidak ditemukan." }, 404, headers);
    }
    return json({ success: true }, 200, headers);
  }

  if (path === "/api/admin/game/margin" && method === "POST") {
    const b = await body(request);
    const slug = String((b && b.slug) || "");
    const raw = b && b.margin_persen;
    const margin = raw === null || raw === "" || raw === undefined ? null : Number(raw);
    if (margin !== null && (!Number.isFinite(margin) || margin < 0 || margin > 100)) {
      return json({ success: false, message: "Margin harus 0 sampai 100 persen." }, 400, headers);
    }
    const r = await db.prepare(
      "UPDATE games SET margin_persen = ?, updated_at = CURRENT_TIMESTAMP WHERE slug = ?"
    ).bind(margin, slug).run();
    if (!r.meta.changes) {
      return json({ success: false, message: "Game tidak ditemukan." }, 404, headers);
    }
    await repriceAll(env);
    return json({ success: true, data: { slug, margin_persen: margin } }, 200, headers);
  }

  if (path === "/api/admin/products" && method === "GET") {
    const q = (url.searchParams.get("q") || "").trim().slice(0, 60);
    const game = (url.searchParams.get("game") || "").trim().slice(0, 80);
    const st = url.searchParams.get("status") || "";
    const limit = angka(url.searchParams.get("limit"), 30, 1, 100);
    const offset = angka(url.searchParams.get("offset"), 0, 0, 100000);

    const where = [];
    const args = [];
    if (q) {
      where.push("(p.name LIKE ? OR p.code LIKE ?)");
      args.push(`%${q}%`, `%${q}%`);
    }
    if (game) { where.push("g.slug = ?"); args.push(game); }
    if (st === "aktif") where.push("p.is_active = 1");
    if (st === "nonaktif") where.push("p.is_active = 0");
    if (st === "manual") where.push("pr.is_manual = 1");

    const base = `
      FROM products p
      JOIN games g ON g.id = p.game_id
      LEFT JOIN product_prices pr ON pr.product_id = p.id AND pr.is_active = 1
      ${where.length ? "WHERE " + where.join(" AND ") : ""}
    `;
    const total = await db.prepare(`SELECT COUNT(*) AS n ${base}`).bind(...args).first();
    const rows = await db.prepare(`
      SELECT p.code, p.name, p.is_active, g.name AS game, g.slug,
             pr.buy_price, pr.sell_price, pr.is_manual
      ${base}
      ORDER BY g.name, pr.sell_price, p.name
      LIMIT ? OFFSET ?
    `).bind(...args, limit, offset).all();
    return json({ success: true, total: total.n, data: rows.results }, 200, headers);
  }

  if (path === "/api/admin/price" && method === "POST") {
    const b = await body(request);
    const code = String((b && b.code) || "").trim();
    const harga = Number(b && b.sell_price);
    if (!code || !Number.isInteger(harga) || harga < 0 || harga > 100000000) {
      return json({ success: false, message: "Harga tidak valid." }, 400, headers);
    }
    const row = await db.prepare(`
      SELECT pr.id, pr.buy_price FROM products p
      JOIN product_prices pr ON pr.product_id = p.id AND pr.is_active = 1
      WHERE p.code = ?
    `).bind(code).first();
    if (!row) {
      return json({ success: false, message: "Produk atau harga tidak ditemukan." }, 404, headers);
    }
    if (harga < row.buy_price) {
      return json({
        success: false,
        message: "Harga jual tidak boleh di bawah modal (Rp " +
          Number(row.buy_price).toLocaleString("id-ID") + ")."
      }, 400, headers);
    }
    await db.prepare(
      "UPDATE product_prices SET sell_price = ?, is_manual = 1 WHERE id = ?"
    ).bind(harga, row.id).run();
    return json({
      success: true,
      data: { sell_price: harga, untung: harga - row.buy_price }
    }, 200, headers);
  }

  if (path === "/api/admin/price/reset" && method === "POST") {
    const b = await body(request);
    const code = String((b && b.code) || "").trim();
    const row = await db.prepare(`
      SELECT pr.id FROM products p
      JOIN product_prices pr ON pr.product_id = p.id AND pr.is_active = 1
      WHERE p.code = ?
    `).bind(code).first();
    if (!row) {
      return json({ success: false, message: "Produk atau harga tidak ditemukan." }, 404, headers);
    }
    await db.prepare("UPDATE product_prices SET is_manual = 0 WHERE id = ?").bind(row.id).run();
    await repriceAll(env);
    const baru = await db.prepare(
      "SELECT sell_price, buy_price FROM product_prices WHERE id = ?"
    ).bind(row.id).first();
    return json({ success: true, data: baru }, 200, headers);
  }

  if (path === "/api/admin/product/toggle" && method === "POST") {
    const b = await body(request);
    const code = String((b && b.code) || "").trim();
    const aktif = b && b.active ? 1 : 0;
    const r = await db.prepare(
      "UPDATE products SET is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE code = ?"
    ).bind(aktif, code).run();
    if (!r.meta.changes) {
      return json({ success: false, message: "Produk tidak ditemukan." }, 404, headers);
    }
    return json({ success: true }, 200, headers);
  }

  return json({ success: false, message: "Metode tidak didukung." }, 405, headers);
}
