function authOk(request, env) {
  const t = request.headers.get("X-Admin-Token") || "";
  const k = env.ADMIN_API_TOKEN || "";
  if (!k || t.length !== k.length) return false;
  let r = 0;
  for (let i = 0; i < k.length; i++) r |= t.charCodeAt(i) ^ k.charCodeAt(i);
  return r === 0;
}

function slugDari(teks) {
  return String(teks || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}

async function bacaBody(request) {
  try { return await request.json(); } catch { return null; }
}

export async function handleGameAdmin(request, env, url, headers, helpers) {
  const { json } = helpers;
  const path = url.pathname;

  // Publik: daftar banner per game (tanpa login), dipakai halaman game
  if (path === "/api/game-banner" && request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT slug, name, banner_url FROM games WHERE is_active = 1 AND banner_url IS NOT NULL AND banner_url != ''"
    ).all();
    return json({ success: true, data: rows.results }, 200, headers);
  }

  const isGameAdmin = path === "/api/admin/games" || path === "/api/admin/game" ||
                      path === "/api/admin/game/status" || path === "/api/admin/game/icon" ||
                      path === "/api/admin/game/banner";
  if (!isGameAdmin) return null;
  if (!authOk(request, env)) return json({ success: false, message: "Akses ditolak." }, 401, headers);

  const db = env.DB;

  if (path === "/api/admin/games" && request.method === "GET") {
    const rows = await db.prepare(
      "SELECT slug, name, icon_url, banner_url, is_active FROM games ORDER BY name"
    ).all();
    return json({ success: true, data: rows.results }, 200, headers);
  }

  if (path === "/api/admin/game" && request.method === "POST") {
    const b = await bacaBody(request);
    const name = String((b && b.name) || "").trim().slice(0, 80);
    if (!name) return json({ success: false, message: "Nama game wajib diisi." }, 400, headers);
    const slug = slugDari(name);
    if (!slug) return json({ success: false, message: "Nama game tidak valid." }, 400, headers);
    const ada = await db.prepare("SELECT id FROM games WHERE slug = ?").bind(slug).first();
    if (ada) return json({ success: false, message: "Game dengan nama itu sudah ada." }, 409, headers);
    await db.prepare(
      "INSERT INTO games (id, slug, name, service_type, is_active) VALUES (?, ?, ?, 'game', 1)"
    ).bind(crypto.randomUUID(), slug, name.toUpperCase()).run();
    return json({ success: true }, 200, headers);
  }

  if (path === "/api/admin/game/status" && request.method === "POST") {
    const b = await bacaBody(request);
    const slug = String((b && b.slug) || "");
    const aktif = Number(b && b.is_active) === 1 ? 1 : 0;
    if (!slug) return json({ success: false, message: "Slug wajib diisi." }, 400, headers);
    await db.prepare(
      "UPDATE games SET is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE slug = ?"
    ).bind(aktif, slug).run();
    return json({ success: true, data: { slug, is_active: aktif } }, 200, headers);
  }

  if (path === "/api/admin/game/icon" && request.method === "POST") {
    const b = await bacaBody(request);
    const slug = String((b && b.slug) || "");
    const img = String((b && b.image) || "");
    if (!slug) return json({ success: false, message: "Slug wajib diisi." }, 400, headers);
    if (img !== "" && !/^data:image\/(jpeg|png|webp);base64,/.test(img)) {
      return json({ success: false, message: "Format harus JPG, PNG, atau WEBP." }, 400, headers);
    }
    if (img.length > 300000) {
      return json({ success: false, message: "Logo terlalu besar. Pilih gambar yang lebih kecil." }, 413, headers);
    }
    await db.prepare(
      "UPDATE games SET icon_url = ?, updated_at = CURRENT_TIMESTAMP WHERE slug = ?"
    ).bind(img || null, slug).run();
    return json({ success: true }, 200, headers);
  }

  if (path === "/api/admin/game/banner" && request.method === "POST") {
    const b = await bacaBody(request);
    const slug = String((b && b.slug) || "");
    const img = String((b && b.image) || "");
    if (!slug) return json({ success: false, message: "Slug wajib diisi." }, 400, headers);
    if (img !== "" && !/^data:image\/(jpeg|png|webp);base64,/.test(img)) {
      return json({ success: false, message: "Format harus JPG, PNG, atau WEBP." }, 400, headers);
    }
    if (img.length > 400000) {
      return json({ success: false, message: "Banner terlalu besar. Pilih gambar yang lebih kecil." }, 413, headers);
    }
    await db.prepare(
      "UPDATE games SET banner_url = ?, updated_at = CURRENT_TIMESTAMP WHERE slug = ?"
    ).bind(img || null, slug).run();
    return json({ success: true }, 200, headers);
  }

  return null;
}
