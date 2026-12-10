
/* Studio Square — Cloudflare admin adapter
   Zadržava postojeći window.SS_ORDERS interfejs za admin.html.
*/

(function (g) {
  "use strict";

  const API = "https://studiosquare-api.fotostudiosquare.workers.dev";
  const TOKEN_KEY = "ss_cf_admin_token";
  const POLL_MS = 15000;
  const PHOTO_CACHE_MS = 50 * 60 * 1000;

  let token = localStorage.getItem(TOKEN_KEY) || "";
  let ordersCache = [];
  let ordersRev = null;
  let photosCache = new Map();

  async function request(path, options = {}) {
    const headers = {
      "Content-Type": "application/json",
      ...(options.headers || {})
    };

    if (token) headers.Authorization = "Bearer " + token;

    const response = await fetch(API + path, {
      ...options,
      headers,
      cache: "no-store"
    });

    let data = {};
    try {
      data = await response.json();
    } catch (_) {}

    if (response.status === 401) {
      token = "";
      localStorage.removeItem(TOKEN_KEY);
      ordersCache = [];
      photosCache.clear();
    }

    if (!response.ok) {
      throw new Error(data.error || "Greška servera (" + response.status + ")");
    }

    return data;
  }

  function toOrder(row) {
    return {
      ...row,
      id: String(row.id),
      photo_format: row.format || "",
      quantity: Number(row.quantity) || 0,
      photo_count: Number(row.photo_count) || 0,
      copies_total: Number(row.copies_total) || 0,
      total_price: Number(row.total_price) || 0,
      status: row.status || "novo"
    };
  }

  async function fetchOrders(force = false) {
    const rev = force || ordersRev === null ? -1 : ordersRev;
    const data = await request(
      "/api/admin/orders?rev=" + encodeURIComponent(rev)
    );

    if (!data.unchanged) {
      ordersCache = (data.orders || []).map(toOrder);
      ordersRev = Number(data.rev);
      photosCache.clear();
    }

    return ordersCache.slice();
  }

  async function login(password) {
    const data = await request("/api/admin/login", {
      method: "POST",
      body: JSON.stringify({ password })
    });

    if (!data.token) {
      throw new Error("Server nije vratio sesiju za prijavu.");
    }

    token = data.token;
    localStorage.setItem(TOKEN_KEY, token);

    ordersRev = null;
    ordersCache = [];
    photosCache.clear();

    const orders = await fetchOrders(true);

    return { ok: true, orders };
  }

  function logout() {
    token = "";
    localStorage.removeItem(TOKEN_KEY);
    ordersCache = [];
    ordersRev = null;
    photosCache.clear();
  }

  function isAuthed() {
    return !!token;
  }

  async function list() {
    return fetchOrders(false);
  }

  async function listPhotos(order) {
    const id = String(order.id);
    const cached = photosCache.get(id);

    if (cached && Date.now() - cached.time < PHOTO_CACHE_MS) {
      return cached.photos;
    }

    const data = await request(
      "/api/admin/orders/" + encodeURIComponent(id) + "/photos"
    );

    const photos = (data.photos || []).map(photo => ({
      name: photo.name || photo.file_name || "",
      copies: Number(photo.copies) || 1,
      fileId: photo.file_path,
      url: photo.url,
      download: photo.download,
      size: Number(photo.size) || 0,
      file_name: photo.file_name || photo.name || ""
    }));

    photosCache.set(id, {
      time: Date.now(),
      photos
    });

    return photos;
  }

  async function setStatus(id, status) {
    const data = await request(
      "/api/admin/orders/" + encodeURIComponent(id),
      {
        method: "PATCH",
        body: JSON.stringify({ status })
      }
    );

    ordersRev = null;
    photosCache.delete(String(id));

    return data;
  }

  async function remove(id) {
    const data = await request(
      "/api/admin/orders/" + encodeURIComponent(id),
      { method: "DELETE" }
    );

    ordersCache = ordersCache.filter(
      order => String(order.id) !== String(id)
    );

    photosCache.delete(String(id));
    ordersRev = null;

    return data;
  }

  async function removePhoto(orderId, filePath) {
    const path = encodeURIComponent(filePath);

    const data = await request(
      "/api/admin/orders/" + encodeURIComponent(orderId) +
      "/photos?path=" + path,
      { method: "DELETE" }
    );

    photosCache.delete(String(orderId));
    ordersRev = null;

    return data;
  }

  function notifyReady(order) {
    const body = "Porudžbina #" + order.id + " je spremna.";

    if (!("Notification" in g)) {
      return { shown: false, body };
    }

    if (Notification.permission === "granted") {
      try {
        new Notification("Studio Square", { body });
        return { shown: true, body };
      } catch (_) {}
    }

    if (Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }

    return { shown: false, body };
  }

  g.SS_ORDERS = {
    endpoint: API,
    pollMs: POLL_MS,
    isMock: false,
    isAuthed,
    login,
    logout,
    list,
    listPhotos,
    setStatus,
    remove,
    removePhoto,
    notifyReady
  };

})(typeof self !== "undefined" ? self : window);
