function authOk(request, env) {
  const t = request.headers.get("X-Admin-Token") || "";
  const k = env.ADMIN_API_TOKEN || "";
  if (!k || t.length !== k.length) return false;
  let r = 0;
  for (let i = 0; i < k.length; i++) r |= t.charCodeAt(i) ^ k.charCodeAt(i);
  return r === 0;
}

const SLOTS = ["banner_slot_1", "banner_slot_2", "banner_slot_3"];

export async function handleBannerApi(request, env, url, headers, helpers) {
  const { json } = helpers;
  const db = env.DB;

  // Publik: website mengambil daftar banner
  if (url.pathname === "/api/banner" && request.method === "GET") {
    const rows = await db.prepare(
      "SELECT key, value FROM site_settings WHERE key IN (?, ?, ?)"
    ).bind(...SLOTS).all();
    const map = {};
    rows.results.forEach(function (r) { map[r.key] = r.value; });
    let images = SLOTS.map(function (k) { return map[k] || ""; }).filter(function (v) { return v; });
    // Cadangan: banner lama (satu gambar) tetap tampil sampai diganti
    if (images.length === 0) {
      const lama = await db.prepare("SELECT value FROM site_settings WHERE key = 'banner_image'").first();
      if (lama && lama.value) images = [lama.value];
    }
    return json({ success: true, data: { images: images, image: images[0] || null } }, 200, headers);
  }

  // Admin: simpan / ganti / hapus satu slot (1, 2, atau 3). Kirim image "" untuk menghapus.
  if (url.pathname === "/api/admin/banner" && request.method === "POST") {
    if (!authOk(request, env)) {
      return json({ success: false, message: "Akses ditolak." }, 401, headers);
    }
    const text = await request.text();
    if (text.length > 1000000) {
      return json({ success: false, message: "Gambar terlalu besar." }, 413, headers);
    }
    let b;
    try { b = JSON.parse(text); } catch { return json({ success: false, message: "Data tidak valid." }, 400, headers); }

    const slot = Number(b && b.slot);
    if (![1, 2, 3].includes(slot)) {
      return json({ success: false, message: "Slot harus 1, 2, atau 3." }, 400, headers);
    }
    const img = String((b && b.image) || "");
    if (img !== "" && !/^data:image\/(jpeg|png|webp);base64,/.test(img)) {
      return json({ success: false, message: "Format harus JPG, PNG, atau WEBP." }, 400, headers);
    }

    await db.prepare(`
      INSERT INTO site_settings (key, value, is_secret, updated_at)
      VALUES (?, ?, 0, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).bind(SLOTS[slot - 1], img).run();

    return json({ success: true }, 200, headers);
  }

  return null;
}
