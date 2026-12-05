export async function handleHaybiCallback(request, env, haybiRequest, json) {
  const raw = await request.text();
  if (raw.length > 20000) return json({ success: false }, 413);

  let data = {};
  try {
    data = JSON.parse(raw);
  } catch {
    data = Object.fromEntries(new URLSearchParams(raw));
  }

  console.log("HAYBI callback:", raw.slice(0, 2000));

  const refId = String(data.ref_id || "").trim();
  if (!refId || refId.length > 150) {
    return json({ success: true, message: "ref_id tidak ditemukan" });
  }

  const order = await env.DB.prepare(
    "SELECT order_id, topup_status FROM orders WHERE order_id = ?"
  ).bind(refId).first();

  if (!order) return json({ success: true, message: "order tidak dikenal" });
  if (["SUCCESS", "FAILED"].includes(order.topup_status)) {
    return json({ success: true, message: "sudah final" });
  }

  // Cek ulang ke HAYBI, bukan percaya isi callback
  const result = await haybiRequest(env, "/cek-status", {}, refId);
  const map = { sukses: "SUCCESS", pending: "PROCESSING", error: "FAILED" };
  const status = map[result.status];
  if (!status) return json({ success: true, message: "status belum jelas" });

  await env.DB.prepare(
    `UPDATE orders
     SET topup_status = ?, haybi_response = ?, updated_at = datetime('now')
     WHERE order_id = ?`
  ).bind(status, JSON.stringify(result), refId).run();

  return json({ success: true });
      }
