export function hitungDiskon(promo, subtotal) {
  if (!promo) return 0;
  const now = new Date().toISOString();
  if (!promo.is_active) return 0;
  if (promo.starts_at && now < promo.starts_at) return 0;
  if (promo.ends_at && now > promo.ends_at) return 0;
  if (promo.usage_limit != null && promo.usage_count >= promo.usage_limit) return 0;
  if (subtotal < promo.min_order_amount) return 0;

  let d = promo.discount_type === "percent"
    ? Math.floor(subtotal * promo.discount_value / 100)
    : promo.discount_value;
  if (promo.max_discount_amount != null) d = Math.min(d, promo.max_discount_amount);
  d = Math.min(d, subtotal);
  return Math.max(d, 0);
}

export async function cariPromo(db, kode) {
  const k = String(kode || "").trim().slice(0, 40);
  if (!k) return null;
  return await db.prepare(
    "SELECT * FROM promos WHERE code = ? AND is_active = 1 LIMIT 1"
  ).bind(k).first();
}
