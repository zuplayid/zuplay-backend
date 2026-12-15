function authOk(request, env) {
  const t = request.headers.get("X-Admin-Token") || "";
  const k = env.ADMIN_API_TOKEN || "";
  if (!k || t.length !== k.length) return false;
  let r = 0;
  for (let i = 0; i < k.length; i++) r |= t.charCodeAt(i) ^ k.charCodeAt(i);
  return r === 0;
}

// Dipanggil dari kode lain untuk mencatat perubahan penting
export async function catatLog(db, aksi, jenis, id, detail) {
  try {
    await db.prepare(`
      INSERT INTO admin_activity_logs (id, action, resource_type, resource_id, details)
      VALUES (?, ?, ?, ?, ?)
    `).bind(
      crypto.randomUUID(),
      String(aksi).slice(0, 60),
      String(jenis || "").slice(0, 40),
      String(id || "").slice(0, 80),
      String(detail || "").slice(0, 500)
    ).run();
  } catch (e) {
    console.log("catatLog gagal:", e.message);
  }
}

// Daftar riwayat aktivitas untuk admin
export async function handleLogAdmin(request, env, url, headers, helpers) {
  const { json } = helpers;
  if (url.pathname !== "/api/admin/logs" || request.method !== "GET") return null;

  if (!authOk(request, env)) {
    return json({ success: false, message: "Akses ditolak." }, 401, headers);
  }
  const rows = await env.DB.prepare(`
    SELECT action, resource_type, resource_id, details, created_at
    FROM admin_activity_logs
    ORDER BY created_at DESC
    LIMIT 100
  `).all();
  return json({ success: true, data: rows.results }, 200, headers);
}
