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
    "SELECT id, status FROM orders WHERE order_number = ?"
  ).bind(refId).first();

  if (!order) return json({ success: true, message: "order tidak dikenal" });

  if (!["paid", "processing"].includes(order.status)) {
    return json({ success: true, message: "order tidak menunggu hasil" });
  }

  // Cek ulang ke HAYBI, bukan percaya isi callback
  const result = await haybiRequest(env, "/cek-status", {}, refId);
  console.log("HAYBI cek-status:", JSON.stringify(result).slice(0, 2000));

  if (result.status !== "sukses") {
    return json({ success: true, message: "belum sukses, status tidak diubah" });
  }

  const message = String(result.pesan || "").slice(0, 500);
  const now = new Date().toISOString();

  await env.DB.batch([
    env.DB.prepare(
      "UPDATE orders SET status = 'success', completed_at = ?, updated_at = ? WHERE id = ?"
    ).bind(now, now, order.id),
    env.DB.prepare(
      `UPDATE topup_transactions
       SET status = 'success', provider_message = ?, completed_at = ?, updated_at = ?
       WHERE order_id = ?`
    ).bind(message, now, now, order.id)
  ]);

  return json({ success: true });
}
