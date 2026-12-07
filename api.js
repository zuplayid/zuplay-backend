const PAYMENT_METHODS = ["qris", "dana", "gopay", "ovo", "shopeepay"];

async function readJson(request) {
  const text = await request.text();
  if (text.length > 5000) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function newOrderNumber() {
  const d = new Date().toISOString().slice(2, 10).replace(/-/g, "");
  const rnd = Array.from(crypto.getRandomValues(new Uint8Array(5)))
    .map(b => b.toString(36).toUpperCase().padStart(2, "0"))
    .join("")
    .slice(0, 8);
  return `ZP-${d}-${rnd}`;
}

function history(db, orderId, oldStatus, newStatus, note) {
  return db.prepare(`
    INSERT INTO order_status_history
      (id, order_id, old_status, new_status, changed_by_type, note)
    VALUES (?, ?, ?, ?, 'system', ?)
  `).bind(crypto.randomUUID(), orderId, oldStatus, newStatus, note);
}

async function sendToHaybi(env, db, orderId, orderNumber, haybiRequest, json, headers) {
  const existing = await db.prepare(
    "SELECT id FROM topup_transactions WHERE order_id = ? LIMIT 1"
  ).bind(orderId).first();

  if (existing) {
    return json({
      success: true,
      message: "Transaksi sudah pernah dikirim ke HAYBI."
    }, 200, headers);
  }

  const item = await db.prepare(`
    SELECT oi.id AS item_id, oi.target_id, oi.target_server,
           pp.id AS pp_id, pp.provider_product_code
    FROM order_items oi
    JOIN product_provider_map m
      ON m.product_id = oi.product_id AND m.is_active = 1
    JOIN provider_products pp ON pp.id = m.provider_product_id
    WHERE oi.order_id = ?
    ORDER BY m.priority
    LIMIT 1
  `).bind(orderId).first();

  if (!item) {
    return json({
      success: false,
      message: "Produk belum terhubung ke HAYBI."
    }, 422, headers);
  }

  const trxId = crypto.randomUUID();
  const now = new Date().toISOString();

  await db.prepare(`
    INSERT INTO topup_transactions
      (id, order_id, order_item_id, provider_id, provider_product_id,
       status, target_id, target_server, requested_at)
    VALUES (?, ?, ?, 'haybi', ?, 'pending', ?, ?, ?)
  `).bind(
    trxId, orderId, item.item_id, item.pp_id,
    item.target_id, item.target_server || null, now
  ).run();

  let result;
  try {
    result = await haybiRequest(
      env,
      "/transaksi",
      {
        produk: item.provider_product_code,
        no_tujuan: item.target_id + (item.target_server || "")
      },
      orderNumber
    );
  } catch (e) {
    await db.prepare(
      "UPDATE topup_transactions SET failure_reason = ?, updated_at = ? WHERE id = ?"
    ).bind(String(e.message).slice(0, 300), now, trxId).run();

    return json({
      success: false,
      message: "Gagal menghubungi HAYBI: " + e.message
    }, 502, headers);
  }

  let topupStatus;
  let orderStatus;

  if (result.status === "sukses") {
    topupStatus = "success";
    orderStatus = "success";
  } else if (result.status === "pending") {
    topupStatus = "processing";
    orderStatus = "processing";
  } else {
    topupStatus = "failed";
    orderStatus = "failed";
  }

  const msg = String(result.pesan || "").slice(0, 500);
  const t = new Date().toISOString();
  const done = orderStatus !== "processing";

  await db.batch([
    db.prepare(`
      UPDATE topup_transactions
      SET status = ?, provider_message = ?, failure_reason = ?,
          processing_at = ?, completed_at = ?, updated_at = ?
      WHERE id = ?
    `).bind(
      topupStatus, msg, topupStatus === "failed" ? msg : null,
      t, done ? t : null, t, trxId
    ),
    db.prepare(`
      UPDATE orders SET status = ?, completed_at = ?, updated_at = ?
      WHERE id = ?
    `).bind(orderStatus, done ? t : null, t, orderId),
    history(db, orderId, "paid", orderStatus, `HAYBI: ${msg}`.slice(0, 300))
  ]);

  return json({
    success: true,
    data: { order_number: orderNumber, status: orderStatus, pesan: msg }
  }, 200, headers);
}

export async function handleApi(request, env, url, headers, helpers) {
  const { json, haybiRequest } = helpers;
  const path = url.pathname;
  const method = request.method;

  if (
    !path.startsWith("/api/catalog") &&
    !path.startsWith("/api/orders") &&
    !path.startsWith("/api/admin/orders")
  ) {
    return null;
  }

  const db = env.DB;
  if (!db) {
    return json({
      success: false,
      message: "Binding D1 DB belum tersedia."
    }, 500, headers);
  }

  // Daftar game aktif
  if (method === "GET" && path === "/api/catalog/games") {
    const rows = await db.prepare(`
      SELECT g.slug, g.name, g.icon_url, g.is_popular
      FROM games g
      WHERE g.is_active = 1
        AND EXISTS (
          SELECT 1 FROM products p
          JOIN product_prices pr
            ON pr.product_id = p.id AND pr.is_active = 1
          WHERE p.game_id = g.id AND p.is_active = 1
        )
      ORDER BY g.is_popular DESC, g.name
    `).all();

    return json({ success: true, data: rows.results }, 200, headers);
  }

  // Produk dan harga jual per game
  if (method === "GET" && path === "/api/catalog/products") {
    const slug = (url.searchParams.get("game") || "").trim();
    if (!slug || slug.length > 80) {
      return json({
        success: false,
        message: "Parameter game wajib diisi."
      }, 400, headers);
    }

    const rows = await db.prepare(`
      SELECT p.code, p.name, pr.sell_price
      FROM products p
      JOIN games g ON g.id = p.game_id
      JOIN product_prices pr
        ON pr.product_id = p.id AND pr.is_active = 1
      WHERE g.slug = ? AND p.is_active = 1
      ORDER BY pr.sell_price ASC
    `).bind(slug).all();

    return json({ success: true, data: rows.results }, 200, headers);
  }

  // Buat pesanan baru (harga selalu diambil dari database)
  if (method === "POST" && path === "/api/orders") {
    const body = await readJson(request);
    if (!body) {
      return json({
        success: false,
        message: "Data tidak valid."
      }, 400, headers);
    }

    const code = String(body.product_code || "").trim();
    const targetId = String(body.target_id || "").trim();
    const targetServer = String(body.target_server || "").trim();
    const phoneRaw = String(body.customer_phone || "").trim();
    const method2 = String(body.payment_method || "").toLowerCase();
    const paymentMethod = PAYMENT_METHODS.includes(method2) ? method2 : "qris";
    const phone = /^[0-9+]{8,16}$/.test(phoneRaw) ? phoneRaw : null;

    if (!code || code.length > 60) {
      return json({
        success: false,
        message: "Produk tidak valid."
      }, 400, headers);
    }

    if (!/^\d{4,20}$/.test(targetId)) {
      return json({
        success: false,
        message: "ID pemain tidak valid."
      }, 400, headers);
    }

    if (targetServer && !/^\d{1,6}$/.test(targetServer)) {
      return json({
        success: false,
        message: "Zone ID tidak valid."
      }, 400, headers);
    }

    const product = await db.prepare(`
      SELECT p.id, p.name, p.code, g.name AS game_name,
             pr.sell_price, pr.buy_price
      FROM products p
      JOIN games g ON g.id = p.game_id
      JOIN product_prices pr
        ON pr.product_id = p.id AND pr.is_active = 1
      WHERE p.code = ? AND p.is_active = 1
      LIMIT 1
    `).bind(code).first();

    if (!product) {
      return json({
        success: false,
        message: "Produk tidak ditemukan."
      }, 404, headers);
    }

    if (product.game_name === "MOBILE LEGENDS" && !targetServer) {
      return json({
        success: false,
        message: "Zone ID wajib diisi untuk Mobile Legends."
      }, 400, headers);
    }

    const orderId = crypto.randomUUID();
    const orderNumber = newOrderNumber();
    const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    await db.batch([
      db.prepare(`
        INSERT INTO orders
          (id, order_number, customer_phone, service_type, status,
           subtotal, grand_total, expires_at)
        VALUES (?, ?, ?, 'game_topup', 'awaiting_payment', ?, ?, ?)
      `).bind(
        orderId, orderNumber, phone,
        product.sell_price, product.sell_price, expires
      ),
      db.prepare(`
        INSERT INTO order_items
          (id, order_id, product_id, product_name_snapshot,
           denomination_snapshot, quantity, unit_sell_price,
           unit_buy_price, subtotal, target_id, target_server)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
      `).bind(
        crypto.randomUUID(), orderId, product.id,
        `${product.game_name} - ${product.name}`, product.name,
        product.sell_price, product.buy_price, product.sell_price,
        targetId, targetServer || null
      ),
      db.prepare(`
        INSERT INTO payments
          (id, order_id, payment_method, amount, status, expired_at)
        VALUES (?, ?, ?, ?, 'pending', ?)
      `).bind(
        crypto.randomUUID(), orderId, paymentMethod,
        product.sell_price, expires
      ),
      history(db, orderId, null, "awaiting_payment", "Pesanan dibuat")
    ]);

    return json({
      success: true,
      data: {
        order_number: orderNumber,
        status: "awaiting_payment",
        product: `${product.game_name} - ${product.name}`,
        total: product.sell_price,
        payment_method: paymentMethod,
        payment_url: null
      }
    }, 201, headers);
  }

  // Cek status pesanan (publik, hanya data terbatas)
  if (method === "GET" && path === "/api/orders/status") {
    const orderNumber = (url.searchParams.get("order_number") || "").trim();
    if (!orderNumber || orderNumber.length > 60) {
      return json({
        success: false,
        message: "order_number wajib diisi."
      }, 400, headers);
    }

    const row = await db.prepare(`
      SELECT o.order_number, o.status, o.grand_total, o.created_at,
             o.completed_at, i.product_name_snapshot AS product
      FROM orders o
      LEFT JOIN order_items i ON i.order_id = o.id
      WHERE o.order_number = ?
      LIMIT 1
    `).bind(orderNumber).first();

    if (!row) {
      return json({
        success: false,
        message: "Pesanan tidak ditemukan."
      }, 404, headers);
    }

    return json({ success: true, data: row }, 200, headers);
  }

  if (method === "GET" && path === "/api/admin/orders") {     if (       !env.ADMIN_API_TOKEN ||       request.headers.get("X-Admin-Token") !== env.ADMIN_API_TOKEN     ) {       return json({         success: false,         message: "Akses ditolak."       }, 401, headers);     }      const rows = await db.prepare(`       SELECT o.order_number, o.status, o.grand_total, o.created_at,              o.paid_at, o.completed_at,              i.product_name_snapshot AS product,              i.unit_buy_price AS modal,              i.target_id, i.target_server       FROM orders o       LEFT JOIN order_items i ON i.order_id = o.id       ORDER BY o.created_at DESC       LIMIT 50     `).all();      return json({ success: true, data: rows.results }, 200, headers);   }    // Khusus admin: tandai lunas (untuk uji, sebelum Midtrans aktif)
  // lalu kirim transaksi ke HAYBI
  if (method === "POST" && path === "/api/admin/orders/mark-paid") {
    if (!env.ADMIN_API_TOKEN) {
      return json({
        success: false,
        message: "ADMIN_API_TOKEN belum dikonfigurasi."
      }, 503, headers);
    }

    if (request.headers.get("X-Admin-Token") !== env.ADMIN_API_TOKEN) {
      return json({
        success: false,
        message: "Akses ditolak."
      }, 401, headers);
    }

    const body = await readJson(request);
    const orderNumber = String(body?.order_number || "").trim();

    const order = await db.prepare(
      "SELECT id, status FROM orders WHERE order_number = ?"
    ).bind(orderNumber).first();

    if (!order) {
      return json({
        success: false,
        message: "Pesanan tidak ditemukan."
      }, 404, headers);
    }

    if (!["awaiting_payment", "paid"].includes(order.status)) {
      return json({
        success: false,
        message: "Status pesanan tidak bisa diproses: " + order.status
      }, 409, headers);
    }

    if (order.status === "awaiting_payment") {
      const now = new Date().toISOString();
      await db.batch([
        db.prepare(`
          UPDATE orders SET status = 'paid', paid_at = ?, updated_at = ?
          WHERE id = ?
        `).bind(now, now, order.id),
        db.prepare(`
          UPDATE payments SET status = 'paid', paid_at = ?, updated_at = ?
          WHERE order_id = ?
        `).bind(now, now, order.id),
        history(db, order.id, "awaiting_payment", "paid", "Ditandai lunas oleh admin")
      ]);
    }

    return await sendToHaybi(
      env, db, order.id, orderNumber, haybiRequest, json, headers
    );
  }

  return json({
    success: false,
    message: "Endpoint tidak ditemukan."
  }, 404, headers);
}
