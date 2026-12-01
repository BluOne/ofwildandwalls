/* public/js/viewer.js — the photo page (/photo/:slug) as a full-screen viewer.
 *
 * The photo fills the stage. A thumbnail strip (a column on the left on desktop,
 * a row at the bottom on phones) scrolls through the photos being browsed: the
 * thumb nearest the strip's centre line is the photo shown, and thumbs near it
 * ease outward. Details slides a card in from the right (a bottom sheet on
 * phones). Clicking the photo goes full screen. The URL follows the photo shown.
 */
(function () {
  var dataEl = document.getElementById("viewerData");
  var viewer = document.getElementById("viewer");

  if (!dataEl || !viewer) return;

  var DATA = JSON.parse(dataEl.textContent);
  var LIST = DATA.photos || [];
  var ICONS = DATA.icons || {};
  var QS = DATA.filterQuery ? "?" + DATA.filterQuery : "";
  // Thumbnail sprite: { url, w, h }; each photo's slice is p.sp = [x, y, w, h].
  var SPRITE = DATA.sprite || null;
  var BLANK = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

  var vStage = document.getElementById("vStage");
  var vRail = document.getElementById("vRail");
  var vTrack = document.getElementById("vTrack");
  var vPanel = document.getElementById("vPanel");
  var vDet = document.getElementById("vDet");
  var vDetTop = document.getElementById("vDetTop");
  var vHint = document.getElementById("vHint");

  // Opened from the gallery, the viewer runs in a full-screen frame over it
  // (?embed=1, see "Photo overlay" in app.js). It then reports to the gallery
  // instead of touching the address bar or leaving the page.
  var EMBED = window.parent !== window && /[?&]embed=1(&|$)/.test(location.search);
  if (EMBED) document.documentElement.classList.add("v-embed");
  // Loaded ahead of time by the gallery, hidden (?warm=1): stays paused —
  // no work each frame — until the gallery shows it ("oww-show").
  var WARM = EMBED && /[?&]warm=1(&|$)/.test(location.search);

  function tellParent(type, extra) {
    if (!EMBED) return;
    var p = cur();
    var shown = vImgs[vPos];
    var msg = { type: type, slug: p ? p.slug : "", rect: p ? fitRect(p) : null,
                src: shown ? (shown.currentSrc || shown.src) : "" };
    for (var k in extra) msg[k] = extra[k];
    try { window.parent.postMessage(msg, location.origin); } catch (e) {}
  }

  var reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var canHover = window.matchMedia("(hover: hover)").matches;
  var isPhone = function () { return window.innerWidth < 768; };

  var vPos = -1, vImgs = [], vThumbs = [], bumps = [];
  var detOpen = false, isFull = false;
  var railAnim = 0, momentum = 0;

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }

  function cur() { return LIST[vPos]; }

  // Size of the photo as shown (object-fit: contain) — for "is the pointer on the photo".
  function fitRect(p) {
    var r = vStage.getBoundingClientRect();
    var pw = p.w || 3, ph = p.h || 2;
    var s = Math.min(r.width / pw, r.height / ph), w = pw * s, h = ph * s;
    return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, width: w, height: h };
  }

  function overPhoto(x, y) {
    var r = fitRect(cur());
    return x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height;
  }

  /* ── build: one <img> per photo in the stage, one thumb per photo in the strip ── */

  function build(start) {
    var stage = document.createDocumentFragment();
    var track = document.createDocumentFragment();

    LIST.forEach(function (p, k) {
      var img = document.createElement("img");
      img.alt = p.alt || p.title || "";
      img.draggable = false;
      img.decoding = "async";
      if (p.c) img.style.background = "transparent";
      stage.appendChild(img);

      var b = document.createElement("button");
      b.type = "button";
      b.dataset.k = k;
      b.setAttribute("aria-label", p.title || "Photo " + (k + 1));
      var t = document.createElement("img");
      t.alt = "";
      // Thumbs are small (the 320px copy): load them all straight away
      // rather than lazily — lazy loading only starts once the strip has
      // scrolled to the current photo, so the thumbs around it came in late.
      // The ones nearest the photo shown go first; the rest at low priority
      // so they never hold up the big photo.
      var near = Math.abs(k - start) <= 8;
      // The ones on screen are decoded in step with the first paint, so they
      // never show an empty box for a frame or two.
      t.decoding = near ? "sync" : "async";
      if (SPRITE && p.sp) {
        // All thumbs come from one sprite image (one request instead of one
        // per photo): a transparent <img> showing its slice as the background.
        // Percentages keep the slice right at any displayed size.
        var x = p.sp[0], y = p.sp[1], w = p.sp[2], h = p.sp[3];
        t.src = BLANK;
        t.style.aspectRatio = w + " / " + h;
        t.style.backgroundImage = "url(" + SPRITE.url + ")";
        t.style.backgroundSize = (SPRITE.w / w) * 100 + "% " + (SPRITE.h / h) * 100 + "%";
        t.style.backgroundPosition =
          (SPRITE.w > w ? (x / (SPRITE.w - w)) * 100 : 0) + "% " +
          (SPRITE.h > h ? (y / (SPRITE.h - h)) * 100 : 0) + "%";
      } else {
        if ("fetchPriority" in t) t.fetchPriority = near ? "high" : "low";
        t.src = p.thumb;
        if (p.w && p.h) t.style.aspectRatio = p.w + " / " + p.h;
      }
      b.appendChild(t);
      track.appendChild(b);
    });

    vStage.appendChild(stage);
    vTrack.appendChild(track);
    vImgs = Array.prototype.slice.call(vStage.children);
    vThumbs = Array.prototype.slice.call(vTrack.children);
    bumps = vThumbs.map(function () { return 0; });
  }

  // Full-size photos load as they're needed: the one shown and its neighbours.
  function ensureLoaded(k) {
    for (var i = k - 1; i <= k + 2; i++) {
      var img = vImgs[i], p = LIST[i];
      if (!img || img.dataset.loaded) continue;
      img.dataset.loaded = "1";
      if (p.srcset) {
        img.srcset = p.srcset;
        img.sizes = "(max-width: 767px) 100vw, 75vw";
      }
      img.src = p.src;
    }
  }

  // Full screen shows the original upload. It loads in the background and
  // replaces the resized copy once it's ready, so the photo never blanks.
  function loadOriginal(k, onReady) {
    var img = vImgs[k], p = LIST[k];
    if (!img || !p.orig || img.dataset.orig) {
      if (onReady) onReady();
      return;
    }
    img.dataset.orig = "loading";
    var full = new Image();
    full.decoding = "async";
    full.onload = function () {
      img.removeAttribute("srcset");
      img.removeAttribute("sizes");
      img.src = p.orig;
      img.dataset.orig = "1";
      if (onReady && k === vPos) onReady();
    };
    full.onerror = function () { delete img.dataset.orig; if (onReady && k === vPos) onReady(); };
    full.src = p.orig;
  }

  /* ── which photo is shown ── */

  var urlTimer = 0;

  function setActive(k) {
    if (k === vPos) return;
    if (vImgs[vPos]) vImgs[vPos].classList.remove("on");
    if (vThumbs[vPos]) vThumbs[vPos].classList.remove("on");
    vPos = k;
    ensureLoaded(k);
    vImgs[k].classList.add("on");
    vThumbs[k].classList.add("on");
    if (isFull) loadOriginal(k, showFullHint);
    renderDetails();

    // Keep the address on the photo shown (so it can be shared or reloaded).
    clearTimeout(urlTimer);
    urlTimer = setTimeout(function () {
      var p = cur();
      var url = "/photo/" + encodeURIComponent(p.slug) + QS;
      var title = (p.title ? p.title + " · " : "") + "Of Wild & Walls";
      // In the gallery's frame, the gallery keeps its own address bar in step.
      if (EMBED) { tellParent("oww-viewer-change", { url: url, title: title }); return; }
      history.replaceState(null, "", url);
      document.title = title;
    }, 250);
  }

  function renderDetails() {
    var p = cur();
    var chips = String(p.settings || "").split(/\s*[·|,]\s*/).filter(Boolean);
    // "Sarus Crane | Antigone antigone" -> "Sarus Crane · Antigone antigone" (scientific name in italics).
    // Every collection the photo is in, shown as chips (in place of tags).
    var collections = (p.collections || []).filter(Boolean);
    var parts = String(p.ref || "").split("|").map(function (x) { return x.trim(); });
    var common = parts[0], sci = parts[1];
    var rows = [
      ["Location", "location", esc(p.location)],
      ["Date", "date", esc(p.date)],
      ["Camera", "camera", esc(p.camera)],
      ["Lens", "lens", esc(p.lens)],
      ["Settings", "settings", chips.length ? '<div class="vchips">' + chips.map(function (c) { return "<span>" + esc(c) + "</span>"; }).join("") + "</div>" : ""],
      ["Category", "category", esc(p.category)],
      ["Collections", "collection", collections.length ? '<div class="vchips">' + collections.map(function (c) { return "<span>" + esc(c) + "</span>"; }).join("") + "</div>" : ""]
    ].filter(function (r) { return r[2]; });

    vDet.innerHTML =
      "<h2>" + esc(p.title) + "</h2>" +
      (common ? '<div class="vref">' + esc(common) + (sci ? " · <i>" + esc(sci) + "</i>" : "") + "</div>" : "") +
      (p.about ? '<p class="vabout">' + esc(p.about) + "</p>" : "") +
      (rows.length
        ? '<dl class="vrows">' + rows.map(function (r) {
            return '<div class="vrow"><dt title="' + r[0] + '" aria-label="' + r[0] + '">' + (ICONS[r[1]] || "") + "</dt><dd>" + r[2] + "</dd></div>";
          }).join("") + "</dl>"
        : "");
    vPanel.scrollTop = 0;
  }

  /* ── the strip ── */

  // Scroll offset that puts thumb k on the strip's centre line.
  function thumbTarget(k) {
    var b = vThumbs[k];
    return isPhone()
      ? b.offsetLeft + b.offsetWidth / 2 - vRail.clientWidth / 2
      : b.offsetTop + b.offsetHeight / 2 - vRail.clientHeight / 2;
  }

  function railPos(v) {
    if (v === undefined) return isPhone() ? vRail.scrollLeft : vRail.scrollTop;
    if (isPhone()) vRail.scrollLeft = v; else vRail.scrollTop = v;
  }

  function stopRail() {
    cancelAnimationFrame(railAnim);
    cancelAnimationFrame(momentum);
    railAnim = momentum = 0;
  }

  function scrollRailTo(k, smooth) {
    stopRail();
    var t = thumbTarget(k);
    if (!smooth || reduce) {
      railPos(t);
      return;
    }
    var from = railPos(), d = t - from, t0 = performance.now(), dur = Math.min(520, 240 + Math.abs(d) * 0.6);
    var f = function (now) {
      var x = Math.min(1, (now - t0) / dur);
      railPos(from + d * (1 - Math.pow(1 - x, 3)));
      railAnim = x < 1 ? requestAnimationFrame(f) : 0;
    };
    railAnim = requestAnimationFrame(f);
  }

  // Keep the strip moving at release speed, slowing each frame, then settle on a thumb.
  function glide(v) {
    stopRail();
    var f = function () {
      railPos(railPos() + v);
      v *= 0.94;
      if (Math.abs(v) > 0.6) momentum = requestAnimationFrame(f);
      else { momentum = 0; scrollRailTo(vPos, true); }
    };
    momentum = requestAnimationFrame(f);
  }

  function step(d) {
    var k = Math.max(0, Math.min(LIST.length - 1, vPos + d));
    setActive(k);
    scrollRailTo(k, true);
  }

  // Each frame: the thumb nearest the centre line becomes the photo; thumbs near
  // it ease outward (quadratic falloff).
  // The strip opens already in its settled shape: the thumbs around the
  // photo shown start at their eased-out position instead of growing into
  // it over the first half second (which looked like the strip loading).
  var railSettled = false;

  // One pass over the strip: ease the thumbs near the centre line outward
  // and make the nearest one the photo shown. `instant` puts them straight
  // at their place (used once at start-up, see below).
  function layoutRail(instant) {
    var ph = isPhone(), rr = vRail.getBoundingClientRect();
    var c = ph ? rr.left + rr.width / 2 : rr.top + rr.height / 2;
    var R = ph ? 170 : 260, MAX = ph ? 14 : 44, best = -1, bd = 1e9;

    for (var k = 0; k < vThumbs.length; k++) {
      var r = vThumbs[k].getBoundingClientRect();
      var m = ph ? r.left + r.width / 2 : r.top + r.height / 2;
      var d = Math.abs(m - c);
      if (d < bd) { bd = d; best = k; }
      if (d > R + 300 && bumps[k] === 0) continue;
      var tgt = d < R ? Math.pow(1 - d / R, 2) * MAX : 0;
      bumps[k] = instant ? tgt : bumps[k] + (tgt - bumps[k]) * 0.14;
      if (Math.abs(bumps[k] - tgt) < 0.05) bumps[k] = tgt;
      vThumbs[k].style.transform = ph ? "translateY(" + -bumps[k] + "px)" : "translateX(" + bumps[k] + "px)";
    }

    if (best >= 0 && best !== vPos) setActive(best);
  }

  // Paused while the gallery keeps this viewer hidden for its next photo.
  var railPaused = false, railLooping = false;

  function railLoop() {
    if (railPaused) { railLooping = false; return; }
    railLooping = true;
    layoutRail(!railSettled);
    railSettled = true;
    requestAnimationFrame(railLoop);
  }

  /* ── controls ── */

  function setDet(o) {
    detOpen = o;
    viewer.classList.toggle("det", o);
    vDetTop.setAttribute("aria-pressed", o ? "true" : "false");
    vDetTop.querySelector("span").textContent = o ? "Hide details" : "Details";
    vPanel.style.transform = "";
  }

  var hintTimer = 0;
  function showHint(text, ms) {
    clearTimeout(hintTimer);
    vHint.textContent = text;
    requestAnimationFrame(function () { vHint.classList.add("on"); });
    if (ms) hintTimer = setTimeout(function () { vHint.classList.remove("on"); }, ms);
  }

  function showFullHint() {
    if (isFull) showHint(canHover ? "Scroll to browse · Click to exit" : "Swipe to browse · Tap to exit", 5500);
  }

  function setFull(o) {
    isFull = o;
    viewer.classList.toggle("full", o);
    if (o) setDet(false);
    clearTimeout(hintTimer);
    vHint.classList.remove("on");
    if (o) {
      var img = vImgs[vPos];
      if (img && !img.dataset.orig && LIST[vPos].orig) showHint("Loading full resolution…", 0);
      loadOriginal(vPos, showFullHint);
    }
  }

  // Back to where the visitor came from on this site, else to the gallery.
  function closeViewer() {
    // In the gallery's frame: the gallery closes it (shrinking the photo back).
    if (EMBED) { tellParent("oww-viewer-close"); return; }
    var sameSite = document.referrer && document.referrer.indexOf(window.location.host) !== -1;
    if (sameSite && history.length > 1) history.back();
    else window.location.href = "/" + QS;
  }

  vDetTop.addEventListener("click", function () { setDet(!detOpen); });
  document.getElementById("vClose").addEventListener("click", closeViewer);

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") {
      if (isFull) setFull(false); else if (detOpen) setDet(false); else closeViewer();
    } else if (e.key === "f") setFull(!isFull);
    else if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); step(1); }
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); step(-1); }
    else if (e.key === "i" || e.key === "d") setDet(!detOpen);
  });

  vTrack.addEventListener("click", function (e) {
    var b = e.target.closest("button");
    if (!b) return;
    var k = +b.dataset.k;
    setActive(k);
    scrollRailTo(k, true);
  });

  // The wheel over the photo drives the strip, so browsing is continuous.
  vStage.addEventListener("wheel", function (e) {
    e.preventDefault();
    stopRail();
    var d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (isPhone()) vRail.scrollLeft += d; else vRail.scrollTop += d;
  }, { passive: false });

  window.addEventListener("resize", function () { if (vPos >= 0) scrollRailTo(vPos, false); });

  // Dragging on the photo scrubs the strip. A slow release moves one photo; a
  // fast one glides through several. A tap on the photo toggles full screen;
  // a tap beside it closes.
  var sw = null;
  vStage.addEventListener("pointerdown", function (e) {
    stopRail();
    sw = { x: e.clientX, y: e.clientY, p0: railPos(), k0: vPos, moved: false, d: 0, hist: [[performance.now(), 0]] };
    vStage.setPointerCapture(e.pointerId);
  });
  vStage.addEventListener("pointermove", function (e) {
    if (!sw) return;
    var dx = e.clientX - sw.x, dy = e.clientY - sw.y;
    if (!sw.moved && Math.hypot(dx, dy) < 6) return;
    sw.moved = true;
    var d = Math.abs(dx) >= Math.abs(dy) ? dx : dy, k = isPhone() ? 0.6 : 1.2;
    sw.d = d;
    railPos(sw.p0 - d * k);
    var now = performance.now();
    sw.hist.push([now, d]);
    while (sw.hist.length > 2 && now - sw.hist[0][0] > 90) sw.hist.shift();
  });
  function endSwipe(e) {
    if (!sw) return;
    var s0 = sw;
    sw = null;
    if (!s0.moved) {
      if (isFull) setFull(false);
      else if (overPhoto(e.clientX, e.clientY)) setFull(true);
      else closeViewer();
      return;
    }
    var h = s0.hist, a = h[0], z = h[h.length - 1];
    var vf = (z[1] - a[1]) / Math.max(16, z[0] - a[0]); // px per ms over the last ~90 ms
    var k = isPhone() ? 0.6 : 1.2;
    if (Math.abs(vf) > 0.45) { glide(-vf * k * 16 * 1.6); return; }
    var dir = Math.abs(s0.d) > 36 ? (s0.d < 0 ? 1 : -1) : 0;
    var t = Math.max(0, Math.min(LIST.length - 1, s0.k0 + dir));
    setActive(t);
    scrollRailTo(t, true);
  }
  vStage.addEventListener("pointerup", endSwipe);
  vStage.addEventListener("pointercancel", function () { if (sw) { sw = null; scrollRailTo(vPos, true); } });

  // The gallery's round cursor (shared with Flow and Grid, see app.js): "+"
  // over the photo itself (not the empty stage around it), and "×" anywhere
  // in full screen, where any click leaves full screen. The normal pointer
  // comes back everywhere else, and while dragging.
  var PC = canHover ? window.owwCursor : null;
  function photoCursor(e) {
    if (!PC) return;
    var on = !(sw && sw.moved) && LIST.length && (isFull || overPhoto(e.clientX, e.clientY));
    viewer.classList.toggle("pc-on", !!on);
    if (on) {
      PC.close(isFull);
      PC.at(e.clientX, e.clientY);
      PC.show();
    } else {
      PC.hide();
    }
  }
  if (PC) {
    vStage.addEventListener("pointermove", photoCursor);
    vStage.addEventListener("pointerdown", photoCursor);
    vStage.addEventListener("pointerup", function (e) { requestAnimationFrame(function () { photoCursor(e); }); });
    vStage.addEventListener("pointerleave", function () { viewer.classList.remove("pc-on"); PC.hide(); });
  }

  // When the strip comes to rest on its own, centre the nearest thumb.
  var railIdle = 0;
  vRail.addEventListener("scroll", function () {
    if (sw || railAnim || momentum) return;
    clearTimeout(railIdle);
    railIdle = setTimeout(function () { if (!sw && !railAnim && !momentum) scrollRailTo(vPos, true); }, 160);
  }, { passive: true });
  vRail.addEventListener("pointerdown", stopRail, { passive: true });
  vRail.addEventListener("touchstart", stopRail, { passive: true });

  // Phones: pull the details sheet down to close it.
  var sh = null;
  vPanel.addEventListener("touchstart", function (e) {
    if (!isPhone() || !detOpen) return;
    sh = { y: e.touches[0].clientY, dy: 0, grab: e.target === document.getElementById("vGrab") };
  }, { passive: true });
  vPanel.addEventListener("touchmove", function (e) {
    if (!sh) return;
    var dy = e.touches[0].clientY - sh.y;
    if (dy > 0 && (sh.grab || vPanel.scrollTop <= 0)) {
      e.preventDefault();
      sh.dy = dy;
      vPanel.style.transition = "none";
      vPanel.style.transform = "translateY(" + dy + "px)";
    } else if (sh.dy === 0) {
      sh = null;
    }
  }, { passive: false });
  function endSheet() {
    if (!sh) return;
    var dy = sh.dy;
    sh = null;
    vPanel.style.transition = "";
    vPanel.style.transform = "";
    if (dy > 70) setDet(false);
  }
  vPanel.addEventListener("touchend", endSheet);
  vPanel.addEventListener("touchcancel", endSheet);

  /* ── start on the photo in the URL ── */

  if (!LIST.length) return;
  var start = Math.max(0, LIST.findIndex(function (p) { return p.slug === DATA.current; }));
  build(start);
  setActive(start);
  // Place the strip now, not on the next animation frame: opened from the
  // gallery the viewer starts invisible, and the browser barely runs
  // animation frames there — the strip would sit flat until it showed and
  // then jump into shape in front of the visitor.
  scrollRailTo(start, false);
  layoutRail(true);
  railSettled = true;
  if (WARM) railPaused = true;
  else { railLooping = true; requestAnimationFrame(railLoop); }

  // In the gallery's frame: say when the strip is built (the gallery shows
  // the viewer then, keeping its zoomed copy over the photo) and when photo k
  // is on screen (the copy goes). `id` matches the gallery's request.
  function announce(k, id) {
    var extra = id == null ? {} : { id: id };
    setTimeout(function () { tellParent("oww-viewer-built", extra); }, 0);
    var img = vImgs[k];
    var sent = false;
    var ready = function () { if (sent) return; sent = true; tellParent("oww-viewer-ready", extra); };
    if (img.complete && img.naturalWidth) setTimeout(ready, 0);
    else { img.addEventListener("load", ready, { once: true }); img.addEventListener("error", ready, { once: true }); }
    setTimeout(ready, 3000);
  }

  if (EMBED) {
    announce(start);

    // The gallery loads this viewer ahead of time, hidden, and reuses it:
    // "oww-show" opens a photo without loading a page (its strip is already
    // built), "oww-hide" pauses it again when the gallery closes it.
    window.addEventListener("message", function (e) {
      if (e.origin !== location.origin || e.source !== window.parent) return;
      var d = e.data || {};
      if (d.type === "oww-reveal") { viewer.classList.remove("v-await"); return; }
      if (d.type === "oww-hide") {
        viewer.classList.remove("v-await");
        railPaused = true;
        clearTimeout(urlTimer);
        stopRail();
        momentum = 0;
        if (isFull) setFull(false);
        if (detOpen) setDet(false);
        return;
      }
      if (d.type !== "oww-show") return;
      var k = LIST.findIndex(function (p) { return p.slug === d.slug; });
      // Not in this viewer's photos: the gallery loads a fresh viewer instead.
      if (k < 0) { tellParent("oww-show-miss", { id: d.id }); return; }
      railPaused = false;
      // The photo stays hidden until the gallery's zoomed copy lands ("oww-reveal").
      viewer.classList.add("v-await");
      if (isFull) setFull(false);
      if (detOpen) setDet(false);
      stopRail();
      momentum = 0;
      setActive(k);
      clearTimeout(urlTimer); // the gallery already shows this photo's address
      scrollRailTo(k, false);
      layoutRail(true);
      railSettled = true;
      if (!railLooping) { railLooping = true; requestAnimationFrame(railLoop); }
      announce(k, d.id);
    });
  }
})();
