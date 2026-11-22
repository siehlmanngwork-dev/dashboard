import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, sendPasswordResetEmail, signOut,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, collection, doc, onSnapshot, query, where, orderBy, documentId,
  writeBatch, setDoc, updateDoc, increment, deleteField,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

// Data layout (Firestore, no Storage needed):
//   users/{uid}/journalDays/{YYYY-MM-DD}                 { title, count, cover, coverId, updatedAt }
//   users/{uid}/journalDays/{YYYY-MM-DD}/items/{itemId}  { type: text|photo|voice|link, ..., createdAt, updatedAt }
// Photos and voice messages are stored inline as compressed data URLs, so every
// item must stay under Firestore's 1 MiB document limit.
const MAX_PHOTO_CHARS = 800_000;   // ~600 KB JPEG
const MAX_AUDIO_BYTES = 680_000;   // ~900 KB once base64-encoded
const MAX_REC_SECONDS = 180;

const $ = (id) => document.getElementById(id);
const show = (id, on) => ($(id).hidden = !on);
const pad = (n) => String(n).padStart(2, "0");
const keyOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseKey = (k) => { const [y, m, d] = k.split("-").map(Number); return new Date(y, m - 1, d); };
const todayKey = () => keyOf(new Date());
const fmtDur = (s) => `${Math.floor(s / 60)}:${pad(Math.floor(s % 60))}`;
const IMG_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/;
const AUD_RE = /^data:audio\/[a-z0-9.+-]+(;[a-z0-9=.+-]+)*;base64,[A-Za-z0-9+/]+=*$/i;

// ---------- Theme (per device) ----------
const applyTheme = (t) => {
  document.documentElement.dataset.theme = t;
  localStorage.setItem("journal.theme", t);
  document.querySelector('meta[name="theme-color"]').content = t === "dark" ? "#1b1815" : "#f6f1e9";
};
applyTheme(localStorage.getItem("journal.theme") ||
  (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
$("theme").onclick = () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");

// ---------- Dialog helpers ----------
document.querySelectorAll("[data-close]").forEach((b) => (b.onclick = () => b.closest("dialog").close()));

// ---------- Setup check ----------
if (!firebaseConfig.apiKey || firebaseConfig.apiKey.startsWith("YOUR_")) {
  show("setup", true);
  throw new Error("Fill in firebase-config.js first.");
}

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

let uid = null;
const daysCol = () => collection(db, "users", uid, "journalDays");
const dayRef = (k) => doc(db, "users", uid, "journalDays", k);
const itemsCol = (k) => collection(db, "users", uid, "journalDays", k, "items");

function friendly(err) {
  const map = {
    "auth/invalid-credential": "Wrong email or password.",
    "auth/email-already-in-use": "That email already has an account. Sign in instead.",
    "auth/weak-password": "Password must be at least 6 characters.",
    "auth/invalid-email": "That email address looks invalid.",
    "auth/missing-email": "Enter your email address first.",
    "auth/too-many-requests": "Too many attempts. Try again later.",
    "auth/operation-not-allowed": "Email/password sign-in is not enabled in Firebase.",
    "permission-denied": "No access. Check the Firestore rules (see README).",
    "invalid-argument": "That item is too large to save.",
  };
  return map[err?.code] || err?.message || String(err);
}

// ---------- Auth ----------
let signUp = false;
$("auth-toggle").onclick = () => {
  signUp = !signUp;
  $("auth-submit").textContent = signUp ? "Create account" : "Sign in";
  $("auth-toggle").textContent = signUp ? "Have an account? Sign in" : "No account yet? Create one";
  $("password").autocomplete = signUp ? "new-password" : "current-password";
  $("auth-msg").textContent = "";
};
$("auth-form").onsubmit = async (e) => {
  e.preventDefault();
  $("auth-msg").textContent = "";
  try {
    const fn = signUp ? createUserWithEmailAndPassword : signInWithEmailAndPassword;
    await fn(auth, $("email").value.trim(), $("password").value);
  } catch (err) {
    $("auth-msg").textContent = friendly(err);
  }
};
$("auth-reset").onclick = async () => {
  const email = $("email").value.trim();
  if (!email) { $("auth-msg").textContent = "Enter your email address first."; return; }
  try {
    await sendPasswordResetEmail(auth, email);
    $("auth-msg").textContent = "If that address has an account, a reset email is on its way.";
  } catch (err) {
    $("auth-msg").textContent = friendly(err);
  }
};
$("logout").onclick = () => signOut(auth);

onAuthStateChanged(auth, (user) => {
  stopMonth(); stopDay();
  if (!user) {
    uid = null;
    show("app", false); show("auth", true);
    return;
  }
  uid = user.uid;
  $("password").value = "";
  show("auth", false); show("app", true);
  route();
});

// ---------- Routing ----------
//   #/                → current month
//   #/month/2026-11   → that month
//   #/day/2026-11-22  → that day's memory page
window.addEventListener("hashchange", () => uid && route());
function route() {
  const h = location.hash;
  let m = h.match(/^#\/day\/(\d{4})-(\d{2})-(\d{2})$/);
  if (m && keyOf(new Date(+m[1], +m[2] - 1, +m[3])) === `${m[1]}-${m[2]}-${m[3]}`) {
    return openDay(`${m[1]}-${m[2]}-${m[3]}`);
  }
  m = h.match(/^#\/month\/(\d{4})-(\d{2})$/);
  if (m && +m[2] >= 1 && +m[2] <= 12) return openMonth(+m[1], +m[2] - 1);
  const now = new Date();
  openMonth(now.getFullYear(), now.getMonth());
}
const goDay = (k) => (location.hash = `#/day/${k}`);
const shiftKey = (k, n) => { const d = parseKey(k); d.setDate(d.getDate() + n); return keyOf(d); };
$("go-today").onclick = () => goDay(todayKey());

// ---------- Month view ----------
let monthUnsub = null;
let month = { y: 0, m: 0 };
function stopMonth() { if (monthUnsub) { monthUnsub(); monthUnsub = null; } }

// Weekday headers, Monday first, in the browser's language.
{
  const base = new Date(2024, 0, 1); // a Monday
  $("m-weekdays").replaceChildren(...Array.from({ length: 7 }, (_, i) => {
    const s = document.createElement("span");
    s.textContent = new Date(base.getFullYear(), 0, 1 + i).toLocaleDateString(undefined, { weekday: "short" });
    return s;
  }));
}

function openMonth(y, m) {
  stopDay(); stopMonth();
  month = { y, m };
  show("view-day", false); show("view-month", true);
  $("m-title").textContent = new Date(y, m, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  document.title = `${$("m-title").textContent} · Journal`;

  const first = new Date(y, m, 1);
  const start = new Date(y, m, 1 - ((first.getDay() + 6) % 7));
  const cells = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    if (i === 35 && d.getMonth() !== m) break; // drop an empty sixth week
    cells.push(d);
  }
  const startKey = keyOf(cells[0]);
  const endKey = keyOf(cells[cells.length - 1]);

  const render = (days) => {
    const tk = todayKey();
    let n = 0;
    $("m-grid").replaceChildren(...cells.map((d) => {
      const k = keyOf(d);
      const info = days.get(k);
      const a = document.createElement("a");
      a.href = `#/day/${k}`;
      a.className = "day-cell card";
      if (d.getMonth() !== m) a.classList.add("other");
      if (k === tk) a.classList.add("today");
      if (k > tk) a.classList.add("future");
      a.setAttribute("aria-label", d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" }));
      const num = document.createElement("span");
      num.className = "num";
      num.textContent = d.getDate();
      a.append(num);
      const count = Math.max(0, info?.count || 0);
      if (info && (count > 0 || info.title)) {
        if (d.getMonth() === m) n++;
        if (typeof info.cover === "string" && IMG_RE.test(info.cover)) {
          a.style.backgroundImage = `url("${info.cover}")`;
          a.classList.add("has-cover");
        }
        if (info.title) {
          const t = document.createElement("span");
          t.className = "ttl";
          t.textContent = info.title;
          a.append(t);
        }
        if (count > 0) {
          const dot = document.createElement("span");
          dot.className = "dot";
          dot.textContent = count;
          dot.title = `${count} item${count === 1 ? "" : "s"}`;
          a.append(dot);
        }
      }
      return a;
    }));
    $("m-summary").textContent = n ? `${n} day${n === 1 ? "" : "s"} with memories this month` : "No memories this month yet. Pick a day to start.";
  };
  render(new Map());

  const q = query(daysCol(), where(documentId(), ">=", startKey), where(documentId(), "<=", endKey));
  monthUnsub = onSnapshot(q,
    (snap) => render(new Map(snap.docs.map((s) => [s.id, s.data()]))),
    (err) => ($("m-summary").textContent = friendly(err)));
}
$("m-prev").onclick = () => { const d = new Date(month.y, month.m - 1, 1); location.hash = `#/month/${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };
$("m-next").onclick = () => { const d = new Date(month.y, month.m + 1, 1); location.hash = `#/month/${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };

// ---------- Day view ----------
let dayKey = null;
let dayData = null;
let items = [];
let dayUnsubs = [];
const pinCache = new Map(); // id -> { sig, el }

function stopDay() {
  flushTitle();
  dayUnsubs.forEach((u) => u());
  dayUnsubs = [];
  dayKey = null;
  dayData = null;
  items = [];
  pinCache.clear();
  $("board").replaceChildren();
}

function setStatus(text, isError = false) {
  $("d-status").textContent = text;
  $("d-status").style.color = isError ? "var(--danger)" : "";
}

function openDay(k) {
  stopMonth(); stopDay();
  dayKey = k;
  const d = parseKey(k);
  show("view-month", false); show("view-day", true);
  $("d-date").textContent = d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  $("d-date").href = `#/month/${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  $("d-title").value = "";
  document.title = `${d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })} · Journal`;
  setStatus("");
  show("d-empty", false);
  window.scrollTo(0, 0);

  dayUnsubs.push(onSnapshot(dayRef(k), (s) => {
    if (k !== dayKey) return;
    dayData = s.exists() ? s.data() : null;
    if (document.activeElement !== $("d-title")) $("d-title").value = dayData?.title || "";
  }, (err) => setStatus(friendly(err), true)));

  dayUnsubs.push(onSnapshot(query(itemsCol(k), orderBy("createdAt")), (snap) => {
    if (k !== dayKey) return;
    items = snap.docs.map((s) => ({ id: s.id, ...s.data() }));
    renderBoard();
  }, (err) => setStatus(friendly(err), true)));
}
$("d-prev").onclick = () => dayKey && goDay(shiftKey(dayKey, -1));
$("d-next").onclick = () => dayKey && goDay(shiftKey(dayKey, 1));
document.addEventListener("keydown", (e) => {
  if (!dayKey || document.querySelector("dialog[open]")) return;
  if (["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName)) return;
  if (e.key === "ArrowLeft") goDay(shiftKey(dayKey, -1));
  if (e.key === "ArrowRight") goDay(shiftKey(dayKey, 1));
});

// Title: saved shortly after typing stops.
let titleTimer = null;
let titlePending = null;
function flushTitle() {
  clearTimeout(titleTimer);
  if (!titlePending || !uid) return;
  const { k, title } = titlePending;
  titlePending = null;
  setDoc(dayRef(k), { title, updatedAt: Date.now() }, { merge: true })
    .catch((err) => setStatus(friendly(err), true));
}
$("d-title").addEventListener("input", () => {
  titlePending = { k: dayKey, title: $("d-title").value.trim() };
  clearTimeout(titleTimer);
  titleTimer = setTimeout(flushTitle, 700);
});
$("d-title").addEventListener("blur", flushTitle);
$("d-title").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.blur(); });
window.addEventListener("pagehide", flushTitle);

// ---------- Board rendering ----------
function tilt(id) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) | 0;
  return ((Math.abs(h) % 9) - 4) * 0.5; // -2deg .. 2deg
}

function toolButton(label, title, onClick, cls = "") {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  b.title = title;
  b.setAttribute("aria-label", title);
  if (cls) b.className = cls;
  b.onclick = onClick;
  return b;
}

function buildPin(it) {
  const el = document.createElement("article");
  el.className = `pin ${it.type}`;
  el.style.setProperty("--tilt", `${tilt(it.id)}deg`);
  const tools = document.createElement("div");
  tools.className = "tools";

  if (it.type === "text") {
    const p = document.createElement("p");
    p.textContent = it.text || "";
    el.append(p);
    tools.append(toolButton("✎", "Edit text", () => openTextDialog(it)));
  } else if (it.type === "photo") {
    const img = document.createElement("img");
    if (IMG_RE.test(it.data || "")) img.src = it.data;
    img.alt = it.caption || "Photo";
    img.loading = "lazy";
    if (it.w && it.h) { img.width = it.w; img.height = it.h; }
    img.onclick = () => openViewer(it);
    el.append(img);
    if (it.caption) {
      const c = document.createElement("p");
      c.className = "cap";
      c.textContent = it.caption;
      el.append(c);
    }
    tools.append(toolButton("✎", "Edit caption", () => openCaptionDialog(it)));
  } else if (it.type === "voice") {
    const label = document.createElement("div");
    label.className = "label";
    label.textContent = `Voice message${it.duration ? ` · ${fmtDur(it.duration)}` : ""}`;
    const audio = document.createElement("audio");
    audio.controls = true;
    audio.preload = "metadata";
    if (AUD_RE.test(it.data || "")) audio.src = it.data;
    el.append(label, audio);
    if (it.caption) {
      const c = document.createElement("p");
      c.className = "cap";
      c.textContent = it.caption;
      el.append(c);
    }
    tools.append(toolButton("✎", "Edit caption", () => openCaptionDialog(it)));
  } else if (it.type === "link") {
    let url = null;
    try { url = new URL(it.url); } catch { /* ignore */ }
    const host = document.createElement("div");
    host.className = "host";
    host.textContent = url ? url.hostname.replace(/^www\./, "") : "link";
    el.append(host);
    const a = document.createElement("a");
    a.textContent = (it.url || "").replace(/^https?:\/\//, "").replace(/\/$/, "");
    if (url && (url.protocol === "https:" || url.protocol === "http:")) {
      a.href = url.href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    }
    el.append(a);
    if (it.note) {
      const n = document.createElement("p");
      n.className = "note";
      n.textContent = it.note;
      el.append(n);
    }
  }

  tools.append(toolButton("✕", "Remove", () => removeItem(it), "del"));
  el.prepend(tools);
  if (it.createdAt) {
    const t = document.createElement("time");
    t.className = "time";
    t.textContent = new Date(it.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    el.append(t);
  }
  return el;
}

// Re-use unchanged pins so a playing voice message keeps playing when other items change.
function renderBoard() {
  const board = $("board");
  const seen = new Set();
  items.forEach((it, i) => {
    const sig = `${it.updatedAt || it.createdAt}|${it.caption || ""}|${it.text || ""}`;
    let entry = pinCache.get(it.id);
    if (!entry || entry.sig !== sig) {
      const el = buildPin(it);
      if (entry) entry.el.replaceWith(el);
      entry = { sig, el };
      pinCache.set(it.id, entry);
    }
    seen.add(it.id);
    if (board.children[i] !== entry.el) board.insertBefore(entry.el, board.children[i] || null);
  });
  for (const [id, entry] of pinCache) {
    if (!seen.has(id)) { entry.el.remove(); pinCache.delete(id); }
  }
  show("d-empty", items.length === 0);
}

// ---------- Saving ----------
async function addItem(data, cover = null) {
  const k = dayKey;
  const ref = doc(itemsCol(k));
  const now = Date.now();
  const batch = writeBatch(db);
  batch.set(ref, { ...data, createdAt: now, updatedAt: now });
  const dayPatch = { count: increment(1), updatedAt: now };
  if (cover) Object.assign(dayPatch, { cover, coverId: ref.id });
  batch.set(dayRef(k), dayPatch, { merge: true });
  await batch.commit();
  return ref.id;
}

async function removeItem(it) {
  const what = { text: "this note", photo: "this photo", voice: "this voice message", link: "this link" }[it.type] || "this item";
  if (!confirm(`Remove ${what}? This cannot be undone.`)) return;
  const k = dayKey;
  const batch = writeBatch(db);
  batch.delete(doc(itemsCol(k), it.id));
  const dayPatch = { count: increment(-1), updatedAt: Date.now() };
  if (dayData?.coverId === it.id) {
    const next = items.find((x) => x.id !== it.id && x.type === "photo" && x.thumb);
    if (next) Object.assign(dayPatch, { cover: next.thumb, coverId: next.id });
    else Object.assign(dayPatch, { cover: deleteField(), coverId: deleteField() });
  }
  batch.set(dayRef(k), dayPatch, { merge: true });
  try {
    await batch.commit();
  } catch (err) {
    setStatus(friendly(err), true);
  }
}

// ---------- Text ----------
let editingText = null;
function openTextDialog(it = null) {
  editingText = it;
  $("text-dialog-title").textContent = it ? "Edit note" : "Write something";
  $("text-body").value = it?.text || "";
  $("text-dialog").showModal();
}
$("add-text").onclick = () => openTextDialog();
$("text-form").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("text-body").value.trim();
  if (!text) return;
  $("text-dialog").close();
  try {
    if (editingText) {
      await updateDoc(doc(itemsCol(dayKey), editingText.id), { text, updatedAt: Date.now() });
    } else {
      await addItem({ type: "text", text });
    }
  } catch (err) {
    setStatus(friendly(err), true);
  }
};

// ---------- Captions (photos and voice) ----------
let captionItem = null;
function openCaptionDialog(it) {
  captionItem = it;
  $("caption-text").value = it.caption || "";
  $("caption-dialog").showModal();
}
$("caption-form").onsubmit = async (e) => {
  e.preventDefault();
  $("caption-dialog").close();
  try {
    await updateDoc(doc(itemsCol(dayKey), captionItem.id), { caption: $("caption-text").value.trim(), updatedAt: Date.now() });
  } catch (err) {
    setStatus(friendly(err), true);
  }
};

// ---------- Links ----------
$("add-link").onclick = () => {
  $("link-form").reset();
  $("link-msg").textContent = "";
  $("link-dialog").showModal();
};
$("link-form").onsubmit = async (e) => {
  e.preventDefault();
  let raw = $("link-url").value.trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) raw = `https://${raw}`;
  let url;
  try { url = new URL(raw); } catch { url = null; }
  if (!url || !["http:", "https:"].includes(url.protocol) || !url.hostname.includes(".")) {
    $("link-msg").textContent = "That doesn't look like a web address.";
    return;
  }
  $("link-dialog").close();
  try {
    await addItem({ type: "link", url: url.href, note: $("link-note").value.trim() });
  } catch (err) {
    setStatus(friendly(err), true);
  }
};

// ---------- Photos ----------
function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`Could not read ${file.name}.`)); };
    img.src = url;
  });
}

function toJpeg(img, maxSide, quality) {
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff"; // flatten transparency
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  return { data: canvas.toDataURL("image/jpeg", quality), w, h };
}

function compressPhoto(img) {
  for (const side of [1600, 1280, 1024, 800, 640]) {
    for (const q of [0.85, 0.75, 0.65]) {
      const out = toJpeg(img, side, q);
      if (out.data.length <= MAX_PHOTO_CHARS) return out;
    }
  }
  throw new Error("This photo could not be made small enough to save.");
}

$("add-photo").onclick = () => $("photo-input").click();
$("photo-input").onchange = async (e) => {
  const files = [...e.target.files].filter((f) => f.type.startsWith("image/"));
  e.target.value = "";
  if (!files.length) return;
  let coverSet = Boolean(dayData?.cover);
  let done = 0;
  for (const [i, file] of files.entries()) {
    setStatus(files.length > 1 ? `Saving photo ${i + 1} of ${files.length}…` : "Saving photo…");
    try {
      const img = await loadImage(file);
      const photo = compressPhoto(img);
      const thumb = toJpeg(img, 320, 0.7).data;
      await addItem({ type: "photo", data: photo.data, thumb, w: photo.w, h: photo.h, caption: "" }, coverSet ? null : thumb);
      coverSet = true;
      done++;
    } catch (err) {
      setStatus(`${file.name}: ${friendly(err)}`, true);
      return;
    }
  }
  setStatus(done > 1 ? `${done} photos pinned.` : "");
  if (done > 1) setTimeout(() => { if ($("d-status").textContent === `${done} photos pinned.`) setStatus(""); }, 3000);
};

// ---------- Voice messages ----------
let rec = null;      // { recorder, stream, chunks, size, started, timer }
let recBlob = null;
let recDuration = 0;

function pickAudioType() {
  if (!window.MediaRecorder) return null;
  return ["audio/webm;codecs=opus", "audio/mp4", "audio/webm", "audio/ogg;codecs=opus"]
    .find((t) => MediaRecorder.isTypeSupported(t)) || "";
}

function resetRecorderUI() {
  $("rec-btn").classList.remove("recording");
  $("rec-btn").setAttribute("aria-label", "Start recording");
  $("rec-time").textContent = "0:00";
  $("rec-preview").hidden = true;
  if ($("rec-preview").src) URL.revokeObjectURL($("rec-preview").src);
  $("rec-preview").removeAttribute("src");
  $("rec-caption").value = "";
  $("rec-msg").textContent = "";
  $("rec-save").disabled = true;
  recBlob = null;
  recDuration = 0;
}

function stopRecording(discard = false) {
  if (!rec) return;
  const r = rec;
  rec = null;
  clearInterval(r.timer);
  r.discard = discard;
  if (r.recorder.state !== "inactive") r.recorder.stop();
  r.stream.getTracks().forEach((t) => t.stop());
  $("rec-btn").classList.remove("recording");
  $("rec-btn").setAttribute("aria-label", "Start recording");
}

async function startRecording() {
  const type = pickAudioType();
  if (type === null) { $("rec-msg").textContent = "This browser can't record audio."; return; }
  resetRecorderUI();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    $("rec-msg").textContent = "Microphone access was blocked. Allow it in the browser and try again.";
    return;
  }
  const opts = { audioBitsPerSecond: 24000 };
  if (type) opts.mimeType = type;
  const recorder = new MediaRecorder(stream, opts);
  const r = { recorder, stream, chunks: [], size: 0, started: Date.now(), timer: null, discard: false };
  recorder.ondataavailable = (ev) => {
    if (!ev.data.size) return;
    r.chunks.push(ev.data);
    r.size += ev.data.size;
    if (r.size > MAX_AUDIO_BYTES && rec === r) {
      stopRecording();
      $("rec-msg").textContent = "Size limit reached, so the recording stopped here.";
    }
  };
  recorder.onstop = () => {
    if (r.discard) return;
    recDuration = Math.min(MAX_REC_SECONDS, (Date.now() - r.started) / 1000);
    const blob = new Blob(r.chunks, { type: recorder.mimeType || type || "audio/webm" });
    if (blob.size > MAX_AUDIO_BYTES * 1.05) {
      $("rec-msg").textContent = "The recording is too large to save. Try a shorter one.";
      return;
    }
    recBlob = blob;
    $("rec-preview").src = URL.createObjectURL(blob);
    $("rec-preview").hidden = false;
    $("rec-save").disabled = false;
  };
  r.timer = setInterval(() => {
    const s = (Date.now() - r.started) / 1000;
    $("rec-time").textContent = fmtDur(s);
    if (s >= MAX_REC_SECONDS) stopRecording();
  }, 250);
  rec = r;
  recorder.start(1000);
  $("rec-btn").classList.add("recording");
  $("rec-btn").setAttribute("aria-label", "Stop recording");
}

$("add-voice").onclick = () => { resetRecorderUI(); $("voice-dialog").showModal(); };
$("rec-btn").onclick = () => (rec ? stopRecording() : startRecording());
$("rec-cancel").onclick = () => $("voice-dialog").close();
$("voice-dialog").addEventListener("close", () => { stopRecording(true); resetRecorderUI(); });
$("rec-save").onclick = async () => {
  if (!recBlob) return;
  const blob = recBlob;
  const caption = $("rec-caption").value.trim();
  const duration = Math.round(recDuration);
  $("voice-dialog").close();
  setStatus("Saving voice message…");
  try {
    const data = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
    await addItem({ type: "voice", data, duration, caption });
    setStatus("");
  } catch (err) {
    setStatus(friendly(err), true);
  }
};

// ---------- Photo viewer ----------
function openViewer(it) {
  if (!IMG_RE.test(it.data || "")) return;
  $("viewer-img").src = it.data;
  $("viewer-img").alt = it.caption || "Photo";
  $("viewer-caption").textContent = it.caption || "";
  $("viewer").showModal();
}
$("viewer").addEventListener("click", (e) => { if (e.target === $("viewer")) $("viewer").close(); });
