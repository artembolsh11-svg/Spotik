const cfg = window.SPOTIFY_CONFIG;
const TOKEN_KEY = "sp_tokens";
const VERIFIER_KEY = "sp_verifier";
const STATE_KEY = "sp_state";
const SETTINGS_KEY = "sp_settings";

const PLAY_ICON = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
const PAUSE_ICON = '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';

let tokens = null;
let nowPlaying = null;
let fetchedAt = 0;
let lastVolume = null;
let draggingVolume = false;
let draggingProgress = false;
let playlists = [];
let currentPlaylist = null;
let searchTimer = null;

const settings = { accent: "#1db954", theme: "dark" };

const $ = (id) => document.getElementById(id);

function randomString(length) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  const values = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(values, (v) => chars[v % chars.length]).join("");
}

function base64UrlEncode(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(text) {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}

function fmtTime(ms) {
  const total = Math.floor((ms || 0) / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m + ":" + String(s).padStart(2, "0");
}

function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove("show"), 3200);
}

function showLogin() {
  $("app").classList.add("hidden");
  $("playerbar").classList.add("hidden");
  $("login").classList.remove("hidden");
  $("redirectUri").textContent = cfg.redirectUri;
}

function showError(message) {
  showLogin();
  const el = $("loginError");
  el.textContent = message;
  el.classList.remove("hidden");
}

async function login() {
  if (!cfg.clientId || cfg.clientId === "YOUR_CLIENT_ID") {
    showError("Укажи clientId в config.js.");
    return;
  }
  const verifier = randomString(64);
  const challenge = base64UrlEncode(await sha256(verifier));
  const state = randomString(16);
  localStorage.setItem(VERIFIER_KEY, verifier);
  localStorage.setItem(STATE_KEY, state);
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: "code",
    redirect_uri: cfg.redirectUri,
    scope: cfg.scopes.join(" "),
    code_challenge_method: "S256",
    code_challenge: challenge,
    state,
    show_dialog: "true"
  });
  window.location.href = "https://accounts.spotify.com/authorize?" + params.toString();
}

function saveTokens(data) {
  tokens = {
    access_token: data.access_token,
    refresh_token: data.refresh_token || (tokens && tokens.refresh_token) || null,
    expires_at: Date.now() + (data.expires_in ? data.expires_in - 60 : 3600) * 1000
  };
  localStorage.setItem(TOKEN_KEY, JSON.stringify(tokens));
}

async function exchangeCode(code) {
  const verifier = localStorage.getItem(VERIFIER_KEY);
  const body = new URLSearchParams({
    client_id: cfg.clientId,
    grant_type: "authorization_code",
    code,
    redirect_uri: cfg.redirectUri,
    code_verifier: verifier
  });
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error_description || data.error || "Ошибка авторизации");
  saveTokens(data);
}

async function refreshAccessToken() {
  if (!tokens || !tokens.refresh_token) throw new Error("Сессия истекла, войди заново");
  const body = new URLSearchParams({
    client_id: cfg.clientId,
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token
  });
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body
  });
  const data = await res.json();
  if (!res.ok) throw new Error("Не удалось обновить сессию");
  saveTokens(data);
}

async function getAccessToken() {
  if (!tokens) return null;
  if (Date.now() > tokens.expires_at) await refreshAccessToken();
  return tokens.access_token;
}

async function api(path, options = {}, retry = true) {
  const token = await getAccessToken();
  if (!token) throw new Error("Нет токена");
  const url = /^https?:\/\//.test(path) ? path : "https://api.spotify.com/v1" + path;
  const res = await fetch(url, {
    ...options,
    headers: { Authorization: "Bearer " + token, ...(options.headers || {}) }
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && retry) {
      try {
        await refreshAccessToken();
        return api(path, options, false);
      } catch (e) {
        logout();
      }
    }
    const err = new Error((data && data.error && data.error.message) || data.error_description || res.statusText);
    err.status = res.status;
    throw err;
  }
  return data;
}

function logout() {
  localStorage.removeItem(TOKEN_KEY);
  tokens = null;
  nowPlaying = null;
  showLogin();
}

async function init() {
  loadSettings();
  applySettings();
  bindEvents();
  const params = new URLSearchParams(window.location.search);
  try {
    if (params.has("error")) {
      showError("Доступ отклонён: " + params.get("error"));
      return;
    }
    if (params.has("code")) {
      if (params.get("state") !== localStorage.getItem(STATE_KEY)) {
        showError("Проверка state не прошла, попробуй снова.");
        return;
      }
      history.replaceState({}, "", window.location.pathname);
      await exchangeCode(params.get("code"));
    } else {
      const saved = localStorage.getItem(TOKEN_KEY);
      if (saved) tokens = JSON.parse(saved);
    }
    if (!tokens) {
      showLogin();
      return;
    }
    await start();
  } catch (e) {
    showError(e.message);
  }
}

async function start() {
  $("login").classList.add("hidden");
  $("app").classList.remove("hidden");
  $("playerbar").classList.remove("hidden");
  try {
    const me = await api("/me");
    renderUser(me);
    playlists = await fetchAllPlaylists();
    renderPlaylistSidebar(playlists);
    renderHome();
  } catch (e) {
    showError(e.message);
    return;
  }
  await refreshState();
  setInterval(refreshState, 1500);
  setInterval(tickProgress, 250);
}

async function fetchAllPlaylists() {
  let url = "/me/playlists?limit=50";
  const all = [];
  while (url && all.length < 1000) {
    const data = await api(url);
    all.push(...(data.items || []));
    url = data.next;
  }
  return all;
}

async function fetchPlaylistTracks(id) {
  let url = "/playlists/" + id + "/tracks?limit=100";
  const all = [];
  while (url && all.length < 2000) {
    const data = await api(url);
    all.push(...(data.items || []));
    url = data.next;
  }
  return all;
}

function renderUser(me) {
  const el = $("user");
  el.innerHTML = "";
  if (me.images && me.images[0]) {
    const img = document.createElement("img");
    img.src = me.images[0].url;
    img.alt = me.display_name || "";
    el.append(img);
  }
  const span = document.createElement("span");
  span.textContent = me.display_name || me.id;
  el.append(span);
}

function imageOf(item) {
  if (item && item.images && item.images[0]) return item.images[0].url;
  return "";
}

function card({ title, subtitle, image, onClick }) {
  const el = document.createElement("div");
  el.className = "card";
  const img = document.createElement("div");
  img.className = "card-img";
  if (image) img.style.backgroundImage = 'url("' + image + '")';
  const h = document.createElement("div");
  h.className = "card-title";
  h.textContent = title;
  const s = document.createElement("div");
  s.className = "card-sub";
  s.textContent = subtitle || "";
  el.append(img, h, s);
  el.addEventListener("click", onClick);
  return el;
}

function sectionTitle(text) {
  const h = document.createElement("h2");
  h.className = "section-title";
  h.textContent = text;
  return h;
}

function renderPlaylistSidebar(items) {
  const box = $("playlists");
  box.innerHTML = "";
  for (const p of items) {
    if (!p) continue;
    const el = document.createElement("div");
    el.className = "pl-item";
    const img = imageOf(p);
    if (img) {
      const image = document.createElement("img");
      image.src = img;
      image.alt = "";
      el.append(image);
    } else {
      const ph = document.createElement("div");
      ph.className = "pl-ph";
      el.append(ph);
    }
    const name = document.createElement("span");
    name.textContent = p.name;
    el.append(name);
    el.addEventListener("click", () => openPlaylist(p.id));
    box.append(el);
  }
}

function renderHome() {
  const content = $("content");
  content.innerHTML = "";
  content.append(sectionTitle("Твои плейлисты"));
  if (!playlists.length) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "Плейлистов пока нет.";
    content.append(p);
    return;
  }
  const grid = document.createElement("div");
  grid.className = "grid";
  for (const p of playlists) {
    if (!p) continue;
    grid.append(card({
      title: p.name,
      subtitle: p.owner ? p.owner.display_name : "Плейлист",
      image: imageOf(p),
      onClick: () => openPlaylist(p.id)
    }));
  }
  content.append(grid);
}

function showLoading() {
  const content = $("content");
  content.innerHTML = "";
  const p = document.createElement("p");
  p.className = "muted";
  p.textContent = "Загрузка…";
  content.append(p);
}

async function openPlaylist(id) {
  showLoading();
  try {
    const [pl, items] = await Promise.all([
      api("/playlists/" + id),
      fetchPlaylistTracks(id)
    ]);
    currentPlaylist = { info: pl, items };
    renderPlaylistView(pl, items);
  } catch (e) {
    toast(e.message);
    renderHome();
  }
}

function renderPlaylistView(pl, items) {
  const content = $("content");
  content.innerHTML = "";

  const header = document.createElement("div");
  header.className = "pl-header";
  const cover = document.createElement("div");
  cover.className = "pl-cover";
  const img = imageOf(pl);
  if (img) cover.style.backgroundImage = 'url("' + img + '")';
  const meta = document.createElement("div");
  meta.className = "pl-meta";
  const kind = document.createElement("div");
  kind.className = "pl-kind";
  kind.textContent = "Плейлист";
  const title = document.createElement("h1");
  title.className = "pl-title";
  title.textContent = pl.name;
  const sub = document.createElement("div");
  sub.className = "pl-sub";
  const owner = pl.owner ? pl.owner.display_name : "";
  const count = items.filter((i) => i && (i.track || i.item)).length;
  sub.textContent = owner + " • " + count + " треков";
  const playBtn = document.createElement("button");
  playBtn.className = "btn-play";
  playBtn.innerHTML = PLAY_ICON;
  playBtn.title = "Слушать";
  playBtn.addEventListener("click", () => play({ context_uri: pl.uri }));
  meta.append(kind, title, sub, playBtn);
  header.append(cover, meta);
  content.append(header);

  const list = document.createElement("div");
  list.className = "tracks";
  let index = 0;
  for (const entry of items) {
    const t = entry && (entry.track || entry.item);
    if (!t || t.is_local) continue;
    list.append(trackRow(t, index, pl.uri));
    index++;
  }
  content.append(list);
}

function trackRow(track, index, contextUri) {
  const row = document.createElement("div");
  row.className = "track-row";

  const num = document.createElement("div");
  num.className = "track-index";
  num.textContent = String(index + 1);

  const thumb = document.createElement("div");
  thumb.className = "track-thumb";
  const artwork = track.album && track.album.images && track.album.images[0]
    ? track.album.images[0].url
    : track.images && track.images[0] ? track.images[0].url : "";
  if (artwork) thumb.style.backgroundImage = 'url("' + artwork + '")';

  const info = document.createElement("div");
  info.className = "track-info";
  const name = document.createElement("div");
  name.className = "track-name";
  name.textContent = track.name;
  const artist = document.createElement("div");
  artist.className = "track-artist";
  artist.textContent = track.artists ? track.artists.map((a) => a.name).join(", ") : (track.show ? track.show.name : "");
  info.append(name, artist);

  const album = document.createElement("div");
  album.className = "track-album";
  album.textContent = track.album ? track.album.name : "";

  const dur = document.createElement("div");
  dur.className = "track-dur";
  dur.textContent = fmtTime(track.duration_ms);

  const playHint = document.createElement("div");
  playHint.className = "row-play";
  playHint.innerHTML = PLAY_ICON;

  row.append(num, thumb, info, album, dur, playHint);
  row.addEventListener("click", () => {
    play({ context_uri: contextUri, offset: { position: index } });
  });
  return row;
}

async function refreshState() {
  if (document.hidden) return;
  try {
    const data = await api("/me/player");
    nowPlaying = data && data.item ? data : null;
    fetchedAt = Date.now();
    renderNowPlaying();
  } catch (e) {
    if (e.status === 401) return;
  }
}

function renderNowPlaying() {
  const np = nowPlaying;
  if (!np) {
    $("trackTitle").textContent = "Не играет";
    $("trackArtist").textContent = "Открой Spotify и включи трек";
    $("cover").style.backgroundImage = "";
    $("playBtn").innerHTML = PLAY_ICON;
    $("curTime").textContent = "0:00";
    $("totalTime").textContent = "0:00";
    $("progressFill").style.width = "0%";
    $("deviceName").textContent = "";
    $("shuffleBtn").classList.remove("active");
    return;
  }
  const item = np.item;
  const artist = item.artists ? item.artists.map((a) => a.name).join(", ") : "";
  const subtitle = artist || (item.show ? item.show.name : "Подкаст");
  $("trackTitle").textContent = item.name;
  $("trackArtist").textContent = subtitle;
  const img = item.album && item.album.images && item.album.images[0]
    ? item.album.images[0].url
    : item.images && item.images[0] ? item.images[0].url : "";
  $("cover").style.backgroundImage = img ? 'url("' + img + '")' : "";
  $("playBtn").innerHTML = np.is_playing ? PAUSE_ICON : PLAY_ICON;
  $("deviceName").textContent = np.device ? "Устройство: " + np.device.name : "";
  $("shuffleBtn").classList.toggle("active", !!np.shuffle_state);
  $("repeatBtn").classList.toggle("active", np.repeat_state && np.repeat_state !== "off");
  if (np.device && np.device.volume_percent != null) {
    lastVolume = np.device.volume_percent;
    if (!draggingVolume) $("volume").value = lastVolume;
  }
  tickProgress();
}

function tickProgress() {
  if (!nowPlaying || !nowPlaying.item) return;
  const duration = nowPlaying.item.duration_ms || 0;
  const elapsed = nowPlaying.is_playing ? Date.now() - fetchedAt : 0;
  const position = Math.min((nowPlaying.progress_ms || 0) + elapsed, duration);
  if (!draggingProgress) {
    const pct = duration ? (position / duration) * 100 : 0;
    $("progressFill").style.width = pct + "%";
  }
  $("curTime").textContent = fmtTime(position);
  $("totalTime").textContent = fmtTime(duration);
}

async function transferToAnyDevice() {
  const data = await api("/me/player/devices");
  const list = (data && data.devices) || [];
  const target = list.find((d) => d.is_active) || list[0];
  if (!target) {
    toast("Открой Spotify на телефоне или ПК и включи любой трек.");
    return false;
  }
  await api("/me/player", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device_ids: [target.id], play: false })
  });
  return true;
}

async function play(body, retry = true) {
  try {
    await api("/me/player/play", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    setTimeout(refreshState, 400);
  } catch (e) {
    if (retry && (e.status === 404 || /active device/i.test(e.message))) {
      if (await transferToAnyDevice()) return play(body, false);
    }
    toast(e.message);
  }
}

function playTrack(uri) {
  play({ uris: [uri] });
}

async function togglePlay() {
  if (!nowPlaying) {
    toast("Сначала включи трек в Spotify, затем управляй отсюда.");
    return;
  }
  try {
    if (nowPlaying.is_playing) {
      await api("/me/player/pause", { method: "PUT" });
    } else {
      await api("/me/player/play", { method: "PUT" });
    }
    setTimeout(refreshState, 300);
  } catch (e) {
    toast(e.message);
  }
}

async function nextTrack() {
  try { await api("/me/player/next", { method: "POST" }); setTimeout(refreshState, 400); }
  catch (e) { toast(e.message); }
}

async function previousTrack() {
  try { await api("/me/player/previous", { method: "POST" }); setTimeout(refreshState, 400); }
  catch (e) { toast(e.message); }
}

async function toggleShuffle() {
  if (!nowPlaying) return;
  const next = !nowPlaying.shuffle_state;
  try {
    await api("/me/player/shuffle?state=" + next, { method: "PUT" });
    nowPlaying.shuffle_state = next;
    $("shuffleBtn").classList.toggle("active", next);
  } catch (e) { toast(e.message); }
}

async function cycleRepeat() {
  const order = ["off", "context", "track"];
  const current = nowPlaying && nowPlaying.repeat_state ? nowPlaying.repeat_state : "off";
  const next = order[(order.indexOf(current) + 1) % order.length];
  try {
    await api("/me/player/repeat?state=" + next, { method: "PUT" });
    if (nowPlaying) nowPlaying.repeat_state = next;
    $("repeatBtn").classList.toggle("active", next !== "off");
  } catch (e) { toast(e.message); }
}

async function seekTo(ratio) {
  if (!nowPlaying || !nowPlaying.item) return;
  const position = Math.round(ratio * nowPlaying.item.duration_ms);
  try {
    await api("/me/player/seek?position_ms=" + position, { method: "PUT" });
    nowPlaying.progress_ms = position;
    fetchedAt = Date.now();
    tickProgress();
  } catch (e) { toast(e.message); }
}

async function setVolume(value) {
  try {
    await api("/me/player/volume?volume_percent=" + value, { method: "PUT" });
  } catch (e) { toast(e.message); }
}

async function doSearch(query) {
  try {
    const data = await api("/search?" + new URLSearchParams({
      q: query,
      type: "track,playlist",
      limit: "12"
    }));
    renderSearch(data, query);
  } catch (e) {
    toast(e.message);
  }
}

function renderSearch(data, query) {
  const content = $("content");
  content.innerHTML = "";
  const tracks = data.tracks ? data.tracks.items : [];
  const pls = data.playlists ? data.playlists.items : [];

  if (pls.length) {
    const g = document.createElement("div");
    g.className = "grid";
    for (const p of pls) {
      if (!p) continue;
      g.append(card({
        title: p.name,
        subtitle: p.owner ? p.owner.display_name : "Плейлист",
        image: imageOf(p),
        onClick: () => openPlaylist(p.id)
      }));
    }
    content.append(sectionTitle("Плейлисты"), g);
  }

  if (tracks.length) {
    const g = document.createElement("div");
    g.className = "grid";
    for (const t of tracks) {
      if (!t) continue;
      g.append(card({
        title: t.name,
        subtitle: t.artists ? t.artists.map((a) => a.name).join(", ") : "",
        image: t.album && t.album.images ? imageOf(t.album) : "",
        onClick: () => playTrack(t.uri)
      }));
    }
    content.append(sectionTitle("Треки"), g);
  }

  if (!pls.length && !tracks.length) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = 'Ничего не найдено по запросу "' + query + '".';
    content.append(p);
  }
}

function lighten(hex, amount) {
  const h = hex.replace("#", "");
  const num = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  let r = (num >> 16) & 255;
  let g = (num >> 8) & 255;
  let b = num & 255;
  r = Math.round(r + (255 - r) * amount);
  g = Math.round(g + (255 - g) * amount);
  b = Math.round(b + (255 - b) * amount);
  return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
}

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    if (saved.accent) settings.accent = saved.accent;
    if (saved.theme) settings.theme = saved.theme;
  } catch (e) {}
}

function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

function applySettings() {
  const root = document.documentElement;
  root.style.setProperty("--green", settings.accent);
  root.style.setProperty("--green-hover", lighten(settings.accent, 0.15));
  document.body.classList.toggle("theme-amoled", settings.theme === "amoled");
  const color = $("accentColor");
  if (color) color.value = settings.accent;
  const seg = $("themeSeg");
  if (seg) {
    for (const btn of seg.querySelectorAll("button")) {
      btn.classList.toggle("active", btn.dataset.theme === settings.theme);
    }
  }
  const sw = $("swatches");
  if (sw) {
    for (const dot of sw.querySelectorAll(".swatch")) {
      dot.classList.toggle("active", dot.dataset.color.toLowerCase() === settings.accent.toLowerCase());
    }
  }
}

function buildSwatches() {
  const presets = ["#1db954", "#e13300", "#7d4bde", "#1e90ff", "#ff2d55", "#ffa500", "#00c4b4", "#f43f5e"];
  const box = $("swatches");
  box.innerHTML = "";
  for (const color of presets) {
    const dot = document.createElement("button");
    dot.className = "swatch";
    dot.dataset.color = color;
    dot.style.background = color;
    dot.addEventListener("click", () => {
      settings.accent = color;
      applySettings();
      saveSettings();
    });
    box.append(dot);
  }
}

function openSettings() {
  buildSwatches();
  applySettings();
  $("settings").classList.remove("hidden");
}

function closeSettings() {
  $("settings").classList.add("hidden");
}

function bindEvents() {
  $("loginBtn").addEventListener("click", login);
  $("logoutBtn").addEventListener("click", logout);
  $("playBtn").addEventListener("click", togglePlay);
  $("nextBtn").addEventListener("click", nextTrack);
  $("prevBtn").addEventListener("click", previousTrack);
  $("shuffleBtn").addEventListener("click", toggleShuffle);
  $("repeatBtn").addEventListener("click", cycleRepeat);
  $("settingsBtn").addEventListener("click", openSettings);
  $("closeSettings").addEventListener("click", closeSettings);
  $("settings").addEventListener("click", (e) => {
    if (e.target === $("settings")) closeSettings();
  });

  $("accentColor").addEventListener("input", (e) => {
    settings.accent = e.target.value;
    applySettings();
    saveSettings();
  });

  $("themeSeg").addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    settings.theme = btn.dataset.theme;
    applySettings();
    saveSettings();
  });

  $("resetSettings").addEventListener("click", () => {
    settings.accent = "#1db954";
    settings.theme = "dark";
    applySettings();
    saveSettings();
  });

  $("muteBtn").addEventListener("click", () => {
    const v = lastVolume && lastVolume > 0 ? 0 : 80;
    $("volume").value = v;
    setVolume(v);
  });

  $("volume").addEventListener("input", (e) => {
    draggingVolume = true;
    setVolume(Number(e.target.value));
  });
  $("volume").addEventListener("change", () => { draggingVolume = false; });

  $("progressTrack").addEventListener("click", (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    seekTo((e.clientX - rect.left) / rect.width);
  });

  const search = $("search");
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    const q = search.value.trim();
    if (!q) {
      if (currentPlaylist) renderPlaylistView(currentPlaylist.info, currentPlaylist.items);
      else renderHome();
      return;
    }
    searchTimer = setTimeout(() => doSearch(q), 400);
  });

  $("homeBtn").addEventListener("click", () => {
    search.value = "";
    currentPlaylist = null;
    renderHome();
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshState();
  });
}

init();
