import { sendToHaybi } from "./api.js";

function plainJson(data, status = 200) {
  return new Response(JSON.stringify(data), { status });
}

// Jaring pengaman: dijalankan otomatis oleh jadwal
export async function reconcileOrders(env, haybiRequest) {
  const db = env.DB;
  if (!db) return;

  const minutesAgo = (m) => new Date(Date.now() - m * 60 * 1000).toISOString();

  // 1. Pesanan "processing" terlalu lama: cek ke HAYBI, jika sukses tandai berhasil
  const processing = await db.prepare(`
    SELECT id, order_number FROM orders
    WHERE status = 'processing' AND updated_at < ?
    ORDER BY updated_at ASC
    LIMIT 10
  `).bind(minutesAgo(5)).all();

  for (const o of processing.results) {
    try {
      const result = await haybiRequest(env, "/cek-status", {}, o.order_number);

      if (result.status === "sukses") {
        const now = new Date().toISOString();
        const msg = String(result.pesan || "").slice(0, 500);

        await db.batch([
          db.prepare(`
            UPDATE orders
            SET status = 'success', completed_at = ?, updated_at = ?
            WHERE id = ?
          `).bind(now, now, o.id),
          db.prepare(`
            UPDATE topup_transactions
            SET status = 'success', provider_message = ?, completed_at = ?, updated_at = ?
            WHERE order_id = ?
          `).bind(msg, now, now, o.id),
          db.prepare(`
            INSERT INTO order_status_history
              (id, order_id, old_status, new_status, changed_by_type, note)
            VALUES (?, ?, 'processing', 'success', 'system', 'Dicek otomatis ke HAYBI')
          `).bind(crypto.randomUUID(), o.id)
        ]);
      }
    } catch (e) {
      console.log("reconcile processing gagal:", o.order_number, e.message);
    }
  }

  // 2. Pesanan sudah dibayar tapi belum pernah dikirim ke HAYBI: kirim sekarang
  const unsent = await db.prepare(`
    SELECT o.id, o.order_number FROM orders o
    WHERE o.status = 'paid' AND o.updated_at < ?
      AND NOT EXISTS (
        SELECT 1 FROM topup_transactions t WHERE t.order_id = o.id
      )
    ORDER BY o.updated_at ASC
    LIMIT 10
  `).bind(minutesAgo(3)).all();

  for (const o of unsent.results) {
    try {
      await sendToHaybi(
        env, db, o.id, o.order_number, haybiRequest, plainJson, {}
      );
    } catch (e) {
      console.log("reconcile kirim gagal:", o.order_number, e.message);
    }
  }
}
