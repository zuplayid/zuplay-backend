import { hitungDiskon, cariPromo } from "./promo-api.js";
import { catatNotif } from "./notif-api.js";

const PAYMENT_METHODS = ["qris", "dana", "gopay", "ovo", "shopeepay"];
const SITE_URL = "https://zuplay.zuplay-id.workers.dev";

// Sandeva boleh menambah biaya kecil (saat ini Rp1) yang ditanggung pembeli
const SANDEVA_FEE_TOLERANCE = 10;

async function readJson(request, limit = 5000) {
  const text = await request.text();
  if (text.length > limit) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function newOrderNumber() {
  const d = new Date().toISOString().slice(2, 10).replace(/-/g, "");
  const rnd = Array.from(crypto.getRandomValues(new Uint8Array(5)))
    .map((b) => b.toString(36).toUpperCase().padStart(2, "0"))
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

async function sha512Hex(text) {
  const buf = await crypto.subtle.digest("SHA-512", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function safeEqual(a, b) {
  a = String(a);
  b = String(b);
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) {
    r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return r === 0;
}

// Ambil nilai pertama yang ada dari beberapa kemungkinan nama field
function pick(obj, keys) {
  for (const k of keys) {
    if (obj && obj[k]) return obj[k];
  }
  return null;
}

// Membuat transaksi QRIS di Sandeva Pay
async function createSandeva(env, orderNumber, amount, label) {
  if (!env.SANDEVA_API_KEY) return null;

  const q = new URLSearchParams({
    amount: String(amount),
    ref: orderNumber,
    note: String(label).slice(0, 60)
  });

  try {
    const res = await fetch("https://sandevapay.biz.id/api/public/create?" + q.toString(), {
      headers: { apikey: env.SANDEVA_API_KEY, Accept: "application/json" }
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok || !data.id) {
      console.log("Sandeva create gagal:", JSON.stringify(data).slice(0, 300));
      return null;
    }

    return {
      redirect_url: pick(data, ["pay_url", "payment_url", "url"]),
      token: data.id,
      total: Number(data.total) || null,
      qr_string: pick(data, ["qris", "qr_string", "qr_code", "qr"]),
      qr_image: pick(data, ["qris_image", "qr_image", "qr_url", "qr_img"])
    };
  } catch (e) {
    console.log("Sandeva create error:", e.message);
    return null;
  }
}

export async function sendToHaybi(env, db, orderId, orderNumber, haybiRequest, json, headers) {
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
    await catatNotif(db, {
      order_id: orderId,
      type: "transaksi_gagal",
      title: "Transaksi gagal",
      message: orderNumber + " gagal diproses HAYBI"
    });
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
    !path.startsWith("/api/admin/orders") &&
    !path.startsWith("/api/midtrans")
  ) {
    return null;
  }

  const db = env.DB;
  if (!db) {
    return json({ success: false, message: "Binding D1 DB belum tersedia." }, 500, headers);
  }

  // Semua logo game dan pulsa untuk halaman depan (termasuk operator)
  if (method === "GET" && path === "/api/catalog/logos") {
    const rows = await db.prepare(`
      SELECT name, icon_url FROM games WHERE is_active = 1
    `).all();
    return json({ success: true, data: rows.results }, 200, headers);
  }

  // Daftar game aktif
  if (method === "GET" && path === "/api/catalog/games") {
    const rows = await db.prepare(`
      SELECT g.slug, g.name, g.icon_url, g.is_popular
      FROM games g
      WHERE g.is_active = 1 AND g.service_type = 'game'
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
      return json({ success: false, message: "Parameter game wajib diisi." }, 400, headers);
    }

    const rows = await db.prepare(`
      SELECT p.code, p.name, pr.sell_price
      FROM products p
      JOIN games g ON g.id = p.game_id
      JOIN product_prices pr
        ON pr.product_id = p.id AND pr.is_active = 1
      WHERE g.slug = ? AND p.is_active = 1
      ORDER BY (CASE WHEN p.name LIKE '%MEMBER%' THEN 0 ELSE 1 END), pr.sell_price ASC
    `).bind(slug).all();

    return json({ success: true, data: rows.results }, 200, headers);
  }

  // Buat pesanan baru (harga selalu diambil dari database)
  if (method === "POST" && path === "/api/orders") {
    const body = await readJson(request);
    if (!body) {
      return json({ success: false, message: "Data tidak valid." }, 400, headers);
    }

    const code = String(body.product_code || "").trim();
    const targetId = String(body.target_id || "").trim();
    const targetServer = String(body.target_server || "").trim();
    const phoneRaw = String(body.customer_phone || "").trim();
    const method2 = String(body.payment_method || "").toLowerCase();
    const paymentMethod = PAYMENT_METHODS.includes(method2) ? method2 : "qris";
    const phone = /^[0-9+]{8,16}$/.test(phoneRaw) ? phoneRaw : null;

    if (!code || code.length > 60) {
      return json({ success: false, message: "Produk tidak valid." }, 400, headers);
    }

    if (!/^\d{4,20}$/.test(targetId)) {
      return json({ success: false, message: "ID pemain tidak valid." }, 400, headers);
    }

    if (targetServer && !/^\d{1,6}$/.test(targetServer)) {
      return json({ success: false, message: "Zone ID tidak valid." }, 400, headers);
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
      return json({ success: false, message: "Produk tidak ditemukan." }, 404, headers);
    }

    if (product.game_name === "MOBILE LEGENDS" && !targetServer) {
      return json({ success: false, message: "Zone ID wajib diisi untuk Mobile Legends." }, 400, headers);
    }

    // Batasi 5 pesanan per 10 menit per ID pemain
    const sepuluhMenitLalu = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const jumlahBaru = await db.prepare(
      "SELECT COUNT(*) AS n FROM order_items WHERE target_id = ? AND created_at >= ?"
    ).bind(targetId, sepuluhMenitLalu).first();

    if (jumlahBaru && jumlahBaru.n >= 5) {
      return json({
        success: false,
        message: "Terlalu banyak pesanan. Coba lagi dalam 10 menit."
      }, 429, headers);
    }

    const orderNumber = newOrderNumber();
    const orderId = crypto.randomUUID();
    const totalBayar = Math.max(product.sell_price, 1000);
    const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const label = `${product.game_name} - ${product.name}`;

    await db.batch([
      db.prepare(`
        INSERT INTO orders
          (id, order_number, customer_phone, service_type, status,
           subtotal, grand_total, expires_at)
        VALUES (?, ?, ?, 'game_topup', 'awaiting_payment', ?, ?, ?)
      `).bind(orderId, orderNumber, phone, product.sell_price, totalBayar, expires),
      db.prepare(`
        INSERT INTO order_items
          (id, order_id, product_id, product_name_snapshot,
           denomination_snapshot, quantity, unit_sell_price,
           unit_buy_price, subtotal, target_id, target_server)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
      `).bind(
        crypto.randomUUID(), orderId, product.id,
        label, product.name,
        product.sell_price, product.buy_price, product.sell_price,
        targetId, targetServer || null
      ),
      db.prepare(`
        INSERT INTO payments
          (id, order_id, payment_method, amount, status, expired_at)
        VALUES (?, ?, ?, ?, 'pending', ?)
      `).bind(crypto.randomUUID(), orderId, paymentMethod, totalBayar, expires),
      history(db, orderId, null, "awaiting_payment", "Pesanan dibuat")
    ]);

    await catatNotif(db, {
      order_id: orderId,
      type: "pesanan_baru",
      title: "Pesanan baru",
      message: orderNumber + " menunggu pembayaran"
    });

    // Minta QRIS dari Sandeva Pay
    const sandeva = await createSandeva(env, orderNumber, totalBayar, label);

    if (sandeva) {
      await db.prepare(`
        UPDATE payments SET payment_url = ?, raw_response = ?, updated_at = ?
        WHERE order_id = ?
      `).bind(
        sandeva.redirect_url,
        JSON.stringify({
          token: sandeva.token,
          qr_string: sandeva.qr_string,
          qr_image: sandeva.qr_image,
          total: sandeva.total
        }).slice(0, 4000),
        new Date().toISOString(),
        orderId
      ).run();
    }

    return json({
      success: true,
      data: {
        order_number: orderNumber,
        status: "awaiting_payment",
        product: label,
        total: totalBayar,
        payment_method: paymentMethod,
        payment_url: sandeva ? sandeva.redirect_url : null,
        qr_string: sandeva ? sandeva.qr_string : null,
        qr_image: sandeva ? sandeva.qr_image : null
      }
    }, 201, headers);
  }

  // Ambil data QRIS untuk halaman pembayaran (publik, nomor pesanan sebagai kunci)
  if (method === "GET" && path === "/api/orders/payment") {
    const orderNumber = (url.searchParams.get("order_number") || "").trim();
    if (!orderNumber || orderNumber.length > 60) {
      return json({ success: false, message: "order_number wajib diisi." }, 400, headers);
    }

    const row = await db.prepare(`
      SELECT o.order_number, o.status, o.grand_total, p.payment_url, p.raw_response
      FROM orders o
      LEFT JOIN payments p ON p.order_id = o.id
      WHERE o.order_number = ?
      LIMIT 1
    `).bind(orderNumber).first();

    if (!row) {
      return json({ success: false, message: "Pesanan tidak ditemukan." }, 404, headers);
    }

    let extra = {};
    try {
      extra = row.raw_response ? JSON.parse(row.raw_response) : {};
    } catch {
      extra = {};
    }

    return json({
      success: true,
      data: {
        order_number: row.order_number,
        status: row.status,
        total: row.grand_total,
        payment_url: row.payment_url || null,
        qr_string: extra.qr_string || null,
        qr_image: extra.qr_image || null
      }
    }, 200, headers);
  }

  // Gambar QR dari Sandeva, diambil lewat backend (nomor pesanan sebagai kunci)
  if (method === "GET" && path === "/api/orders/qr") {
    const orderNumber = (url.searchParams.get("order_number") || "").trim();
    if (!orderNumber || orderNumber.length > 60) {
      return new Response("order_number wajib diisi", { status: 400, headers });
    }

    const row = await db.prepare(`
      SELECT p.raw_response FROM orders o
      LEFT JOIN payments p ON p.order_id = o.id
      WHERE o.order_number = ?
      LIMIT 1
    `).bind(orderNumber).first();

    let qrUrl = null;
    try {
      qrUrl = row && row.raw_response ? JSON.parse(row.raw_response).qr_image : null;
    } catch {
      qrUrl = null;
    }

    if (!qrUrl || !/^https:\/\/sandevapay\.biz\.id\//.test(qrUrl)) {
      return new Response("QR tidak ditemukan", { status: 404, headers });
    }

    const res = await fetch(qrUrl);
    if (!res.ok) {
      return new Response("QR gagal diambil", { status: 502, headers });
    }

    return new Response(await res.arrayBuffer(), {
      status: 200,
      headers: {
        ...headers,
        "Content-Type": "image/svg+xml",
        "Cache-Control": "no-store"
      }
    });
  }

  // Cek status pesanan (publik, hanya data terbatas)
  if (method === "GET" && path === "/api/orders/status") {
    const orderNumber = (url.searchParams.get("order_number") || "").trim();
    if (!orderNumber || orderNumber.length > 60) {
      return json({ success: false, message: "order_number wajib diisi." }, 400, headers);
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
      return json({ success: false, message: "Pesanan tidak ditemukan." }, 404, headers);
    }

    return json({ success: true, data: row }, 200, headers);
  }

  // Notifikasi pembayaran dari Midtrans (tidak dipakai lagi, dibiarkan agar tidak error)
  if (method === "POST" && path === "/api/midtrans/notification") {
    const body = await readJson(request, 30000);
    if (!body) {
      return json({ success: false, message: "Data tidak valid." }, 400, headers);
    }

    const key = env.MIDTRANS_SIGNATURE_KEY || env.MIDTRANS_SERVER_KEY;
    if (!key) {
      return json({ success: false, message: "Kunci Midtrans belum dikonfigurasi." }, 503, headers);
    }

    const orderNumber = String(body.order_id || "");
    const expected = await sha512Hex(
      orderNumber + String(body.status_code || "") + String(body.gross_amount || "") + key
    );

    if (!safeEqual(expected, String(body.signature_key || ""))) {
      return json({ success: false, message: "Signature tidak valid." }, 403, headers);
    }

    const order = await db.prepare(
      "SELECT id, status, grand_total FROM orders WHERE order_number = ?"
    ).bind(orderNumber).first();

    if (!order) {
      return json({ success: true, message: "Pesanan tidak dikenal." }, 200, headers);
    }

    if (Number(body.gross_amount) !== Number(order.grand_total)) {
      console.log("Midtrans: jumlah tidak cocok untuk", orderNumber);
      return json({ success: false, message: "Jumlah tidak cocok." }, 400, headers);
    }

    const ts = String(body.transaction_status || "");
    const fraud = String(body.fraud_status || "");
    const isPaid =
      ts === "settlement" || (ts === "capture" && (!fraud || fraud === "accept"));
    const isFailed = ["deny", "cancel", "expire", "failure"].includes(ts);
    const now = new Date().toISOString();

    if (isPaid) {
      await catatNotif(db, {
        order_id: order.id,
        type: "pembayaran_berhasil",
        title: "Pembayaran berhasil",
        message: orderNumber + " sudah dibayar, diteruskan ke HAYBI"
      });

      if (["awaiting_payment", "pending"].includes(order.status)) {
        await db.batch([
          db.prepare(`
            UPDATE orders SET status = 'paid', paid_at = ?, updated_at = ?
            WHERE id = ?
          `).bind(now, now, order.id),
          db.prepare(`
            UPDATE payments
            SET status = 'paid', paid_at = ?, raw_response = ?, updated_at = ?
            WHERE order_id = ?
          `).bind(now, JSON.stringify(body).slice(0, 4000), now, order.id),
          history(db, order.id, order.status, "paid", "Dibayar via Midtrans")
        ]);
      }

      if (["awaiting_payment", "pending", "paid"].includes(order.status)) {
        await sendToHaybi(env, db, order.id, orderNumber, haybiRequest, json, headers);
      }

      return json({ success: true }, 200, headers);
    }

    if (isFailed && ["awaiting_payment", "pending"].includes(order.status)) {
      const newStatus = ts === "expire" ? "expired" : "cancelled";
      const payStatus = ts === "expire" ? "expired" : "failed";

      await db.batch([
        db.prepare("UPDATE orders SET status = ?, updated_at = ? WHERE id = ?")
          .bind(newStatus, now, order.id),
        db.prepare(`
          UPDATE payments SET status = ?, raw_response = ?, updated_at = ?
          WHERE order_id = ?
        `).bind(payStatus, JSON.stringify(body).slice(0, 4000), now, order.id),
        history(db, order.id, order.status, newStatus, `Midtrans: ${ts}`)
      ]);
    }

    return json({ success: true }, 200, headers);
  }

  // Khusus admin: daftar pesanan
  if (method === "GET" && path === "/api/admin/orders") {
    if (!env.ADMIN_API_TOKEN || request.headers.get("X-Admin-Token") !== env.ADMIN_API_TOKEN) {
      return json({ success: false, message: "Akses ditolak." }, 401, headers);
    }

    const rows = await db.prepare(`
      SELECT o.order_number, o.status, o.grand_total, o.created_at,
             o.paid_at, o.completed_at,
             i.product_name_snapshot AS product,
             i.unit_buy_price AS modal,
             i.target_id, i.target_server
      FROM orders o
      LEFT JOIN order_items i ON i.order_id = o.id
      ORDER BY o.created_at DESC
      LIMIT 50
    `).all();

    return json({ success: true, data: rows.results }, 200, headers);
  }

  // Khusus admin: tandai lunas (uji manual) lalu kirim transaksi ke HAYBI
  if (method === "POST" && path === "/api/admin/orders/mark-paid") {
    if (!env.ADMIN_API_TOKEN) {
      return json({ success: false, message: "ADMIN_API_TOKEN belum dikonfigurasi." }, 503, headers);
    }

    if (request.headers.get("X-Admin-Token") !== env.ADMIN_API_TOKEN) {
      return json({ success: false, message: "Akses ditolak." }, 401, headers);
    }

    const body = await readJson(request);
    const orderNumber = String(body?.order_number || "").trim();

    const order = await db.prepare(
      "SELECT id, status FROM orders WHERE order_number = ?"
    ).bind(orderNumber).first();

    if (!order) {
      return json({ success: false, message: "Pesanan tidak ditemukan." }, 404, headers);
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

    return await sendToHaybi(env, db, order.id, orderNumber, haybiRequest, json, headers);
  }

  return json({ success: false, message: "Endpoint tidak ditemukan." }, 404, headers);
}

// Dipanggil dari callback Sandeva Pay ketika pembayaran masuk
export async function handleSandevaPaid(env, st, haybiRequest, headers) {
  const db = env.DB;
  const out = (obj, status) => new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, "Content-Type": "application/json" }
  });

  const ref = String(st.ref || "");
  const order = await db.prepare(
    "SELECT id, status, grand_total FROM orders WHERE order_number = ?"
  ).bind(ref).first();

  if (!order) return out({ success: true, message: "pesanan tidak dikenal" }, 200);

  // Terima jika jumlah sama, atau selisih hanya biaya kecil dari Sandeva
  const dibayar = Number(st.total);
  const harga = Number(order.grand_total);
  if (!(dibayar >= harga && dibayar - harga <= SANDEVA_FEE_TOLERANCE)) {
    console.log("Sandeva: jumlah tidak cocok", ref, dibayar, harga);
    return out({ success: false, message: "Jumlah tidak cocok." }, 400);
  }

  if (!["awaiting_payment", "pending"].includes(order.status)) {
    return out({ success: true, message: "sudah diproses" }, 200);
  }

  const now = new Date().toISOString();
  await db.batch([
    db.prepare("UPDATE orders SET status = 'paid', paid_at = ?, updated_at = ? WHERE id = ?")
      .bind(now, now, order.id),
    db.prepare("UPDATE payments SET status = 'paid', paid_at = ?, updated_at = ? WHERE order_id = ?")
      .bind(now, now, order.id),
    history(db, order.id, order.status, "paid", "Dibayar via Sandeva Pay")
  ]);

  return await sendToHaybi(env, db, order.id, ref, haybiRequest, (o, s) => out(o, s), headers);
}

// Cek nama (versi 1): cocok persis dengan nama produk CEK USERNAME <GAME>
export async function handleCekNama(env, url, haybiRequest, headers) {
  const out = (obj, status) => new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, "Content-Type": "application/json" }
  });

  const game = String(url.searchParams.get("game") || "").trim().toUpperCase().slice(0, 60);
  const id = String(url.searchParams.get("id") || "").trim();
  const zone = String(url.searchParams.get("zone") || "").trim();

  if (!game || !/^\d{4,20}$/.test(id) || (zone && !/^\d{1,6}$/.test(zone))) {
    return out({ success: false, message: "Data tidak valid." }, 400);
  }

  const pp = await env.DB.prepare(`
    SELECT provider_product_code FROM provider_products
    WHERE provider_id = 'haybi' AND is_active = 1
      AND UPPER(provider_product_name) = ?
    LIMIT 1
  `).bind("CEK USERNAME " + game).first();

  if (!pp) {
    return out({ success: false, message: "Cek nama untuk game ini belum tersedia." }, 404);
  }

  try {
    const refId = "CN" + Date.now() + Math.floor(Math.random() * 1000);
    const result = await haybiRequest(
      env,
      "/transaksi",
      { produk: pp.provider_product_code, no_tujuan: id + zone },
      refId
    );

    let nama = result.status === "sukses" ? String(result.sn || "").trim() : "";
    for (let i = 0; !nama && i < 100; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const row = await env.DB.prepare("SELECT nama FROM cek_nama WHERE ref_id = ?").bind(refId).first();
      if (row && row.nama) nama = row.nama;
    }
    console.log("cek nama raw:", JSON.stringify(result).slice(0, 500));

    if (!nama) {
      return out({ success: false, message: "Nama tidak ditemukan." }, 404);
    }

    return out({ success: true, nama }, 200);
  } catch (e) {
    return out({ success: false, message: "Gagal cek nama." }, 502);
  }
}

// Cek nama (versi 2): mencocokkan nama game dengan kata-kata di nama produk
export async function handleCekNama2(env, url, haybiRequest, headers) {
  const out = (obj, status) => new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, "Content-Type": "application/json" }
  });

  const game = String(url.searchParams.get("game") || "").trim().toUpperCase().slice(0, 60);
  const id = String(url.searchParams.get("id") || "").trim();
  const zone = String(url.searchParams.get("zone") || "").trim();

  if (!game || !/^\d{4,20}$/.test(id) || (zone && !/^\d{1,6}$/.test(zone))) {
    return out({ success: false, message: "Data tidak valid." }, 400);
  }

  const norm = (s) => String(s).toUpperCase().replace(/[^A-Z0-9 ]/g, " ").split(/\s+/).filter(Boolean)
    .map((w) => (w.length > 3 && w.endsWith("S") ? w.slice(0, -1) : w))
    .filter((w) => !["CEK", "NAMA", "USERNAME"].includes(w));

  const alias = { AOV: "ARENA OF VALOR", COD: "CALL OF DUTY", HOK: "HONOR OF KINGS", ML: "MOBILE LEGEND", MLBB: "MOBILE LEGEND" };
  const gameWords = norm(alias[game] || game);

  const rows = await env.DB.prepare(`
    SELECT provider_product_code, provider_product_name FROM provider_products
    WHERE provider_id = 'haybi' AND is_active = 1
      AND UPPER(provider_product_name) LIKE 'CEK%USERNAME%'
  `).all();

  let best = null;
  let bestScore = 0;
  for (const r of rows.results || []) {
    const words = norm(r.provider_product_name);
    if (!words.length) continue;
    const cocok = words.every((w) => gameWords.includes(w));
    if (cocok && words.length > bestScore) {
      best = r;
      bestScore = words.length;
    }
  }

  if (!best) {
    return out({ success: false, message: "Cek nama untuk game ini belum tersedia." }, 404);
  }

  try {
    const refId = "CN" + Date.now() + Math.floor(Math.random() * 1000);
    const result = await haybiRequest(
      env,
      "/transaksi",
      { produk: best.provider_product_code, no_tujuan: id + zone },
      refId
    );

    let nama = result.status === "sukses" ? String(result.sn || "").trim() : "";
    for (let i = 0; !nama && i < 8; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const row = await env.DB.prepare("SELECT nama FROM cek_nama WHERE ref_id = ?").bind(refId).first();
      if (row && row.nama) nama = row.nama;
    }

    if (!nama) {
      return out({ success: false, message: "Nama tidak ditemukan." }, 404);
    }

    return out({ success: true, nama }, 200);
  } catch (e) {
    return out({ success: false, message: "Gagal cek nama." }, 502);
  }
}
