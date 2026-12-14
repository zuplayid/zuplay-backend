const KUNCI = ["pengumuman", "whatsapp", "banner_judul", "banner_teks", "footer"];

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
  if (t.length > 6000) return null;
  try { return JSON.parse(t); } catch { return null; }
}

export async function handleSiteApi(request, env, url, headers, helpers) {
  const { json } = helpers;
  const path = url.pathname;
  const method = request.method;
  if (path !== "/api/site" && path !== "/api/admin/site") return null;
  const db = env.DB;
  if (!db) return json({ success: false, message: "Binding D1 DB belum tersedia." }, 500, headers);

  // Publik: hanya kunci yang diizinkan, bukan rahasia
  if (path === "/api/site" && method === "GET") {
    const rows = await db.prepare(
      "SELECT key, value FROM site_settings WHERE is_secret = 0"
    ).all();
    const data = {};
    rows.results.forEach(r => { if (KUNCI.includes(r.key)) data[r.key] = r.value; });
    return json({ success: true, data }, 200, headers);
  }

  if (!authOk(request, env)) return json({ success: false, message: "Akses ditolak." }, 401, headers);

  if (method === "GET") {
    const rows = await db.prepare("SELECT key, value, updated_at FROM site_settings").all();
    return json({ success: true, data: rows.results.filter(r => KUNCI.includes(r.key)) }, 200, headers);
  }

  if (method === "POST") {
    const b = await body(request);
    const kunci = String((b && b.key) || "");
    const nilai = String((b && b.value) ?? "").slice(0, 1000);
    if (!KUNCI.includes(kunci)) return json({ success: false, message: "Pengaturan tidak dikenal." }, 400, headers);
    await db.prepare(`
      INSERT INTO site_settings (key, value, is_secret, updated_at)
      VALUES (?, ?, 0, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).bind(kunci, nilai).run();
    return json({ success: true }, 200, headers);
  }

  return json({ success: false, message: "Metode tidak didukung." }, 405, headers);
}
