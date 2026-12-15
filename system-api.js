function authOk(request, env) {
  const t = request.headers.get("X-Admin-Token") || "";
  const k = env.ADMIN_API_TOKEN || "";
  if (!k || t.length !== k.length) return false;
  let r = 0;
  for (let i = 0; i < k.length; i++) r |= t.charCodeAt(i) ^ k.charCodeAt(i);
  return r === 0;
}

export async function handleSystemAdmin(request, env, url, headers, helpers) {
  const { json, haybiRequest } = helpers;
  if (url.pathname !== "/api/admin/system" || request.method !== "GET") return null;

  if (!authOk(request, env)) {
    return json({ success: false, message: "Akses ditolak." }, 401, headers);
  }

  const cek = { backend: "online", database: "gagal", haybi: "belum dicek", midtrans_kunci: env.MIDTRANS_SERVER_KEY ? "terpasang" : "belum" };

  try {
    await env.DB.prepare("SELECT 1").first();
    cek.database = "online";
  } catch (e) {
    cek.database = "gagal: " + e.message;
  }

  try {
    const r = await haybiRequest(env, "/cek-saldo");
    cek.haybi = r && r.rc === "00" ? "terhubung" : "error: " + (r.pesan || "tidak diketahui");
  } catch (e) {
    cek.haybi = "gagal: " + e.message;
  }

  return json({ success: true, data: cek, waktu: new Date().toISOString() }, 200, headers);
}
