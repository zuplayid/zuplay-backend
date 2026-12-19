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

async function bacaBody(request) {
  try { return await request.json(); } catch { return null; }
}

export async function handleProductAdmin(request, env, url, headers, helpers) {
  const { json } = helpers;
  if (url.pathname !== "/api/admin/product/add" || request.method !== "POST") return null;
  if (!authOk(request, env)) return json({ success: false, message: "Akses ditolak." }, 401, headers);

  const db = env.DB;
  const b = await bacaBody(request);
  const gameSlug = String((b && b.game_slug) || "").trim();
  const nama = String((b && b.name) || "").trim().slice(0, 120);
  const label = String((b && b.label) || "").trim().slice(0, 40);
  const modal = Number(b && b.modal);

  if (!gameSlug) return json({ success: false, message: "Pilih game dulu." }, 400, headers);
  if (!nama) return json({ success: false, message: "Nama produk wajib diisi." }, 400, headers);
  if (!Number.isFinite(modal) || modal <= 0) return json({ success: false, message: "Harga modal harus lebih dari 0." }, 400, headers);

  const game = await db.prepare("SELECT id FROM games WHERE slug = ?").bind(gameSlug).first();
  if (!game) return json({ success: false, message: "Game tidak ditemukan." }, 404, headers);

  const kode = ("custom-" + gameSlug + "-" + Date.now().toString(36)).slice(0, 80);
  const productId = crypto.randomUUID();

  await db.prepare(`
    INSERT INTO products (id, game_id, product_type, name, code, denomination_unit, provider_product_code, is_active)
    VALUES (?, ?, 'game_topup', ?, ?, ?, NULL, 1)
  `).bind(productId, game.id, nama, kode, label || null).run();

  await db.prepare(`
    INSERT INTO product_prices (id, product_id, buy_price, sell_price, customer_fee, is_active)
    VALUES (?, ?, ?, ?, 0, 1)
  `).bind(crypto.randomUUID(), productId, modal, hargaJual(modal)).run();

  return json({ success: true, data: { code: kode, sell_price: hargaJual(modal) } }, 200, headers);
}
