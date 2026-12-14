function authOk(request, env) {
  const t = request.headers.get("X-Admin-Token") || "";
  const k = env.ADMIN_API_TOKEN || "";
  if (!k || t.length !== k.length) return false;
  let r = 0;
  for (let i = 0; i < k.length; i++) r |= t.charCodeAt(i) ^ k.charCodeAt(i);
  return r === 0;
}

// Dipanggil dari kode lain untuk mencatat kejadian penting
export async function catatNotif(db, data) {
  try {
    await db.prepare(`
      INSERT INTO notifications (id, order_id, channel, type, title, message, status, sent_at)
      VALUES (?, ?, 'web', ?, ?, ?, 'sent', CURRENT_TIMESTAMP)
    `).bind(
      crypto.randomUUID(),
      data.order_id || null,
      String(data.type).slice(0, 40),
      String(data.title).slice(0, 120),
      String(data.message).slice(0, 500)
    ).run();
  } catch (e) {
    console.log("catatNotif gagal:", e.message);
  }
}

// Daftar notifikasi untuk lonceng di admin
export async function handleNotifAdmin(request, env, url, headers, helpers) {
  const { json } = helpers;
  if (url.pathname !== "/api/admin/notifications" || request.method !== "GET") return null;

  if (!authOk(request, env)) {
    return json({ success: false, message: "Akses ditolak." }, 401, headers);
  }
  const rows = await env.DB.prepare(`
    SELECT id, type, title, message, created_at
    FROM notifications
    WHERE channel = 'web'
    ORDER BY created_at DESC
    LIMIT 30
  `).all();
  return json({ success: true, data: rows.results }, 200, headers);
}
