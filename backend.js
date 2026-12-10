
/* Studio Square — Cloudflare customer backend
   Zadržava window.SS_BACKEND interfejs za postojeći index.html.
*/
(function () {
  "use strict";

  var API = "https://studiosquare-api.fotostudiosquare.workers.dev";
  var CONCURRENCY = 4;
  var TRIES = 6;
  var UPLOAD_TIMEOUT_MS = 3 * 60 * 1000;
  var BATCH_SIZE = 50;

  var resume = new WeakMap();

  function wait(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  async function readError(response) {
    var txt = "";
    try { txt = await response.text(); } catch (_) {}
    try {
      var data = JSON.parse(txt);
      return data.error || data.message || txt;
    } catch (_) {
      return txt || ("HTTP " + response.status);
    }
  }

  async function api(path, options) {
    options = options || {};
    var headers = Object.assign({}, options.headers || {});

    if (options.body != null && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }

    var response = await fetch(API + path, {
      method: options.method || "GET",
      headers: headers,
      body: options.body == null ? undefined : options.body,
      cache: "no-store"
    });

    var data = {};
    try { data = await response.json(); } catch (_) {}

    if (!response.ok) {
      var error = new Error(data.error || "Greška servera (" + response.status + ")");
      error.status = response.status;
      error.data = data;
      throw error;
    }

    return data;
  }

  function uploadHeaders(token) {
    return { "X-Upload-Token": token };
  }

  function safeName(name, index) {
    var clean = String(name || "photo.jpg")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .replace(/_+/g, "_")
      .replace(/\.[a-zA-Z0-9]+$/, "")
      .slice(0, 120) + ".jpg";

    return String(index + 1).padStart(4, "0") + "-" + clean;
  }

  function expectedKey(id, photo, index) {
    return String(id) + "/" + safeName(photo.name, index);
  }

  function transient(status) {
    return status === 0 || status === 408 || status === 429 || status >= 500;
  }

  function waitOnline(maxMs) {
    if (navigator.onLine !== false) return Promise.resolve();

    return new Promise(function (resolve) {
      var timer = setTimeout(done, maxMs);

      function done() {
        clearTimeout(timer);
        window.removeEventListener("online", done);
        resolve();
      }

      window.addEventListener("online", done);
    });
  }

  async function shrink(file) {
    var source = null;

    try {
      if (window.createImageBitmap) source = await createImageBitmap(file);
    } catch (_) {}

    if (!source) {
      source = await new Promise(function (resolve, reject) {
        var img = new Image();
        var url = URL.createObjectURL(file);

        img.onload = function () {
          URL.revokeObjectURL(url);
          resolve(img);
        };

        img.onerror = function () {
          URL.revokeObjectURL(url);
          reject(new Error("Fotografija ne može da se obradi."));
        };

        img.src = url;
      });
    }

    var width = source.width || source.naturalWidth;
    var height = source.height || source.naturalHeight;
    var scale = Math.min(1, 6000 / Math.max(width, height));

    var canvas = document.createElement("canvas");
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);

    var context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(source, 0, 0, canvas.width, canvas.height);

    if (source.close) source.close();

    var blob = await new Promise(function (resolve) {
      canvas.toBlob(resolve, "image/jpeg", 0.9);
    });

    if (!blob || !blob.size) {
      throw new Error("Fotografija ne može da se obradi.");
    }

    return blob;
  }

  async function uploadedKeys(id, token) {
    var data = await api(
      "/api/orders/" + encodeURIComponent(id) + "/uploaded",
      { headers: uploadHeaders(token) }
    );

    return new Set(data.keys || []);
  }

  async function getUploadUrls(id, token, photos, indices) {
    var files = indices.map(function (index) {
      return {
        n: index,
        name: photos[index].name || "photo.jpg"
      };
    });

    var data = await api(
      "/api/orders/" + encodeURIComponent(id) + "/upload-urls",
      {
        method: "POST",
        headers: uploadHeaders(token),
        body: JSON.stringify({ files: files })
      }
    );

    return data.urls || [];
  }

  async function putPhoto(urlInfo, file) {
    var controller = window.AbortController
      ? new AbortController()
      : null;

    var timer = controller
      ? setTimeout(function () {
          controller.abort();
        }, UPLOAD_TIMEOUT_MS)
      : null;

    try {
      var response = await fetch(urlInfo.url, {
        method: "PUT",
        headers: urlInfo.headers || { "Content-Type": "image/jpeg" },
        body: file,
        signal: controller ? controller.signal : undefined
      });

      if (!response.ok) {
        var message = await readError(response);
        var error = new Error(
          "Slanje fotografije nije uspelo (" +
          response.status + "): " + message
        );
        error.status = response.status;
        throw error;
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function uploadOne(id, token, photo, index, urlInfo) {
    if (!photo || !photo.file || !photo.file.size) {
      var missing = new Error(
        "Fotografija " + (index + 1) + " nije dostupna za slanje."
      );
      missing.fatal = true;
      throw missing;
    }

    await waitOnline(60000);

    try {
      await putPhoto(urlInfo, photo.file);
    } catch (error) {
      if (error.status === 413) {
        var smaller = await shrink(photo.file);
        await waitOnline(60000);
        await putPhoto(urlInfo, smaller);
        return;
      }
      throw error;
    }
  }

  async function pool(items, limit, task) {
    var next = 0;
    var failed = [];
    var fatal = null;

    async function worker() {
      while (next < items.length && !fatal) {
        var item = items[next++];

        try {
          await task(item);
        } catch (error) {
          if (error.fatal) {
            fatal = error;
          } else {
            failed.push({ item: item, error: error });
          }
        }
      }
    }

    var workers = [];

    for (var i = 0; i < Math.min(limit, items.length); i++) {
      workers.push(worker());
    }

    await Promise.all(workers);

    if (fatal) throw fatal;

    return failed;
  }

  async function submitOrder(order, photos, onProgress) {
    if (!Array.isArray(photos)) {
      throw new Error("Spisak fotografija nije ispravan.");
    }

    var state = resume.get(photos);

    if (!state) {
      state = { id: null, token: null };
      resume.set(photos, state);
    }

    if (!state.id) {
      var created = await api("/api/orders", {
        method: "POST",
        body: JSON.stringify({
          full_name: order.full_name,
          phone: order.phone,
          address: order.address || "",
          note: order.note || "",
          format: order.photo_format || "",
          quantity: Number(order.photo_quantity) || 0,
          total_price: Number(order.total_price) || 0,
          photo_count: photos.length
        })
      });

      if (!created.id || !created.upload_token) {
        throw new Error("Server nije pravilno kreirao porudžbinu.");
      }

      state.id = String(created.id);
      state.token = created.upload_token;
    }

    var id = state.id;
    var token = state.token;

    var items = photos.map(function (photo, index) {
      return {
        n: index,
        name: photo.name || "photo.jpg",
        copies: Number(photo.qty) || 1
      };
    });

    var already = await uploadedKeys(id, token);
    var sent = new Set();

    photos.forEach(function (photo, index) {
      if (already.has(expectedKey(id, photo, index))) {
        sent.add(index);
      }
    });

    function progress() {
      if (onProgress) onProgress(sent.size, photos.length);
    }

    progress();

    var remaining = [];

    for (var i = 0; i < photos.length; i++) {
      if (!sent.has(i)) remaining.push(i);
    }

    for (var batchStart = 0; batchStart < remaining.length; batchStart += BATCH_SIZE) {
      var batch = remaining.slice(batchStart, batchStart + BATCH_SIZE);

      for (var round = 0; round < TRIES && batch.length; round++) {
        if (round > 0) {
          await wait(Math.min(20000, 1000 * Math.pow(2, round)));
        }

        var urls = await getUploadUrls(id, token, photos, batch);
        var byNumber = new Map();

        urls.forEach(function (item) {
          byNumber.set(Number(item.n), item);
        });

        var failed = await pool(batch, CONCURRENCY, async function (index) {
          var urlInfo = byNumber.get(index);

          if (!urlInfo || !urlInfo.url) {
            throw new Error("Server nije pripremio adresu za fotografiju " + (index + 1));
          }

          await uploadOne(id, token, photos[index], index, urlInfo);
          sent.add(index);
          progress();
        });

        batch = failed.map(function (item) {
          return item.item;
        });

        if (batch.length && round === TRIES - 1) {
          throw failed[0].error;
        }
      }
    }

    if (sent.size !== photos.length) {
      throw new Error(
        "Poslato je " + sent.size + " od " + photos.length +
        " fotografija. Porudžbina još nije završena."
      );
    }

    var verification = await uploadedKeys(id, token);

    var missing = items.filter(function (item) {
      return !verification.has(
        expectedKey(id, photos[item.n], item.n)
      );
    });

    if (missing.length) {
      throw new Error(
        "Server još ne vidi svih " + photos.length +
        " fotografija. Pokušajte ponovo."
      );
    }

    try {
      await api(
        "/api/orders/" + encodeURIComponent(id) + "/finalize",
        {
          method: "POST",
          headers: uploadHeaders(token),
          body: JSON.stringify({ items: items })
        }
      );
    } catch (error) {
      var status = null;

      try {
        status = await orderStatus(id, order.phone);
      } catch (_) {}

      if (!(status && status.ok && status.status !== "upload")) {
        throw error;
      }
    }

    resume.delete(photos);

    console.info(
      "SS_BACKEND: Cloudflare porudžbina",
      id,
      "—",
      photos.length,
      "fotografija"
    );

    return id;
  }

  async function orderStatus(id, phone) {
    return api("/api/order-status", {
      method: "POST",
      body: JSON.stringify({
        p_id: String(id),
        p_phone: String(phone || "")
      })
    });
  }

  window.SS_BACKEND = {
    submitOrder: submitOrder,
    orderStatus: orderStatus,
    endpoint: API
  };
})();
