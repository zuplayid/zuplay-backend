export async function handleCatalogPulsa(request, env, url, headers, helpers) {
  const { json } = helpers;
  if (url.pathname !== "/api/catalog/pulsa" || request.method !== "GET") return null;

  const op = (url.searchParams.get("op") || "")
    .toLowerCase()
    .replace(/[^a-z0-9.-]/g, "")
    .replace(/\./g, "-")
    .slice(0, 40);
  const tipe = url.searchParams.get("type") === "kuota" ? "kuota" : "pulsa";
  if (!op) return json({ success: false, message: "Parameter op wajib diisi." }, 400, headers);

  const rows = await env.DB.prepare(`
    SELECT p.code, p.name, pr.sell_price,
           COALESCE(json_extract(pp.raw_metadata, '$.is_active'), 1) AS aktif
    FROM products p
    JOIN games g ON g.id = p.game_id
    JOIN product_prices pr ON pr.product_id = p.id AND pr.is_active = 1
    LEFT JOIN provider_products pp ON pp.provider_product_code = p.provider_product_code
    WHERE g.slug = ? AND p.product_type = ? AND p.is_active = 1
    ORDER BY pr.sell_price ASC
    LIMIT 500
  `).bind("pulsa-" + op, tipe).all();

  const data = rows.results.map(function (r) {
    return {
      code: r.code,
      name: r.name,
      sell_price: r.sell_price,
      habis: Number(r.aktif) === 0
    };
  });

  return json({ success: true, data }, 200, headers);
}
