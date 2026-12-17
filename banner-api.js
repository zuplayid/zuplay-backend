function authOk(request, env) {
  const t = request.headers.get("X-Admin-Token") || "";
  const k = env.ADMIN_API_TOKEN || "";
  if (!k || t.length !== k.length) return false;
  let r = 0;
  for (let i = 0; i < k.length; i++) r |= t.charCodeAt(i) ^ k.charCodeAt(i);
  return r === 0;
}

export async function handleBannerApi(request, env, url, headers, helpers) {
  const { json } = helpers;
  const db = env.DB;

  // Publik: website mengambil gambar banner
  if (url.pathname === "/api/banner" && request.method === "GET") {
    const row = await db.prepare("SELECT value FROM site_settings WHERE key = 'banner_image'").first();
    return json({ success: true, data: { image: row ? row.value : null } }, 200, headers);
  }

  // Admin: simpan gambar banner (kirim "" untuk menghapus)
  if (url.pathname === "/api/admin/banner" && request.method === "POST") {
    if (!authOk(request, env)) {
      return json({ success: false, message: "Akses ditolak." }, 401, headers);
    }
    const text = await request.text();
    if (text.length > 900000) {
      return json({ success: false, message: "Gambar terlalu besar. Pilih gambar yang lebih kecil." }, 413, headers);
    }
    let b;
    try { b = JSON.parse(text); } catch { return json({ success: false, message: "Data tidak valid." }, 400, headers); }
    const img = String((b && b.image) || "");
    if (img !== "" && !/^data:image\/(jpeg|png|webp);base64,/.test(img)) {
      return json({ success: false, message: "Format harus JPG, PNG, atau WEBP." }, 400, headers);
    }
    await db.prepare(`
      INSERT INTO site_settings (key, value, is_secret, updated_at)
      VALUES ('banner_image', ?, 0, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).bind(img).run();
    return json({ success: true }, 200, headers);
  }

  return null;
}
