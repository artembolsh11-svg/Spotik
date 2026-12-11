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
let searchQuery = "";
let searchTimer = null;
let searchSeq = 0;
let currentView = { type: "home" };
let viewStack = [];
let currentTrackId = null;
let currentTrackSaved = false;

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
  $("bottomnav").classList.add("hidden");
  $("nowView").classList.add("hidden");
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
    scope: data.scope || (tokens && tokens.scope) || "",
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

async function fetchAllPages(path) {
  let url = path;
  const all = [];
  while (url && all.length < 3000) {
    const data = await api(url);
    all.push(...(data.items || []));
    url = data.next;
  }
  return all;
}

function logout() {
  localStorage.removeItem(TOKEN_KEY);
  tokens = null;
  nowPlaying = null;
  showLogin();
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

function applySettings() {
  const root = document.documentElement;
  root.style.setProperty("--green", settings.accent);
  root.style.setProperty("--green-hover", lighten(settings.accent, 0.15));
  document.body.classList.toggle("theme-amoled", settings.theme === "amoled");
  if ($("accentColor")) $("accentColor").value = settings.accent;
  if ($("themeSeg")) {
    for (const btn of $("themeSeg").querySelectorAll("button")) {
      btn.classList.toggle("active", btn.dataset.theme === settings.theme);
    }
  }
  if ($("swatches")) {
    for (const dot of $("swatches").querySelectorAll(".swatch")) {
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

function imageOf(item) {
  if (item && item.images && item.images[0]) return item.images[0].url;
  return "";
}

function trackArtwork(track) {
  if (!track) return "";
  if (track.album && track.album.images && track.album.images[0]) return track.album.images[0].url;
  if (track.images && track.images[0]) return track.images[0].url;
  return "";
}

function artistNames(track) {
  if (!track) return "";
  if (track.artists) return track.artists.map((a) => a.name).join(", ");
  if (track.show) return track.show.name;
  return "";
}

function content() {
  return $("content");
}

function showLoading() {
  const c = content();
  c.innerHTML = "";
  const p = document.createElement("p");
  p.className = "muted";
  p.textContent = "Загрузка…";
  c.append(p);
}

function message(text) {
  const c = content();
  c.innerHTML = "";
  const p = document.createElement("p");
  p.className = "muted";
  p.textContent = text;
  c.append(p);
}

function sectionTitle(text) {
  const h = document.createElement("h2");
  h.className = "section-title";
  h.textContent = text;
  return h;
}

function gridEl(className) {
  const g = document.createElement("div");
  g.className = className || "grid";
  return g;
}

function card({ title, subtitle, image, onClick, round }) {
  const el = document.createElement("div");
  el.className = "card";
  const img = document.createElement("div");
  img.className = "card-img" + (round ? " round" : "");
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

function detailHeader({ image, kind, title, sub, onPlay, round }) {
  const header = document.createElement("div");
  header.className = "pl-header";
  const cover = document.createElement("div");
  cover.className = "pl-cover" + (round ? " round" : "");
  if (image) cover.style.backgroundImage = 'url("' + image + '")';
  const meta = document.createElement("div");
  meta.className = "pl-meta";
  const k = document.createElement("div");
  k.className = "pl-kind";
  k.textContent = kind || "";
  const t = document.createElement("h1");
  t.className = "pl-title" + (round ? " round" : "");
  t.textContent = title;
  const s = document.createElement("div");
  s.className = "pl-sub";
  s.textContent = sub || "";
  meta.append(k, t, s);
  if (onPlay) {
    const b = document.createElement("button");
    b.className = "btn-play";
    b.innerHTML = PLAY_ICON;
    b.title = "Слушать";
    b.addEventListener("click", onPlay);
    meta.append(b);
  }
  header.append(cover, meta);
  return header;
}

function trackRow(track, index, onPlay) {
  const row = document.createElement("div");
  row.className = "track-row";

  const num = document.createElement("div");
  num.className = "track-index";
  num.textContent = String(index + 1);

  const thumb = document.createElement("div");
  thumb.className = "track-thumb";
  const art = trackArtwork(track);
  if (art) thumb.style.backgroundImage = 'url("' + art + '")';

  const info = document.createElement("div");
  info.className = "track-info";
  const name = document.createElement("div");
  name.className = "track-name";
  name.textContent = track.name;
  const artist = document.createElement("div");
  artist.className = "track-artist";
  artist.textContent = artistNames(track);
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
  row.addEventListener("click", onPlay);
  return row;
}

function renderTracks(tracks, onPlayAt) {
  const list = document.createElement("div");
  list.className = "tracks";
  tracks.forEach((t, i) => {
    if (!t) return;
    list.append(trackRow(t, i, () => onPlayAt(i, t)));
  });
  return list;
}

function navigate(view, opts) {
  const reset = opts && opts.reset;
  if (reset) viewStack = [];
  else viewStack.push(currentView);
  currentView = view;
  syncNav();
  updateBack();
  renderView(view);
}

function goBack() {
  if (!viewStack.length) return;
  currentView = viewStack.pop();
  syncNav();
  updateBack();
  renderView(currentView);
}

function updateBack() {
  $("backBtn").classList.toggle("hidden", viewStack.length === 0);
}

function syncNav() {
  const map = { home: "home", search: "search", library: "library" };
  const tab = map[currentView.type] || "";
  document.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  });
}

async function renderView(view) {
  try {
    if (view.type === "home") return await renderHome();
    if (view.type === "search") return await renderSearchView();
    if (view.type === "library") return await renderLibrary();
    if (view.type === "playlist") return await renderPlaylistView(view.id);
    if (view.type === "album") return await renderAlbumView(view.id);
    if (view.type === "artist") return await renderArtistView(view.id);
    if (view.type === "liked") return await renderLikedView();
  } catch (e) {
    toast(e.message);
    message("Не удалось загрузить. Попробуй ещё раз.");
  }
}

function openPlaylist(id) { navigate({ type: "playlist", id }); }
function openAlbum(id) { navigate({ type: "album", id }); }
function openArtist(id) { navigate({ type: "artist", id }); }
function openLiked() { navigate({ type: "liked" }); }

async function loadPlaylists() {
  playlists = await fetchAllPages("/me/playlists?limit=50");
  renderPlaylistSidebar(playlists);
  return playlists;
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

function greeting() {
  const h = new Date().getHours();
  if (h < 6) return "Доброй ночи";
  if (h < 12) return "Доброе утро";
  if (h < 18) return "Добрый день";
  return "Добрый вечер";
}

async function renderHome() {
  showLoading();
  const [recent, topArtists] = await Promise.all([
    api("/me/player/recently-played?limit=12").catch(() => null),
    api("/me/top/artists?limit=10&time_range=short_term").catch(() => null)
  ]);
  if (!playlists.length) await loadPlaylists();

  const c = content();
  c.innerHTML = "";

  const greet = document.createElement("h1");
  greet.className = "greeting";
  greet.textContent = greeting();
  c.append(greet);

  const recentTracks = recent && recent.items ? recent.items.map((i) => i.track).filter(Boolean) : [];
  if (recentTracks.length) {
    const g = gridEl();
    for (const t of recentTracks) {
      g.append(card({
        title: t.name,
        subtitle: artistNames(t),
        image: trackArtwork(t),
        onClick: () => playTrack(t.uri)
      }));
    }
    c.append(sectionTitle("Недавно слушали"), g);
  }

  if (topArtists && topArtists.items && topArtists.items.length) {
    const g = gridEl();
    for (const a of topArtists.items) {
      g.append(card({
        title: a.name,
        subtitle: "Исполнитель",
        image: imageOf(a),
        round: true,
        onClick: () => openArtist(a.id)
      }));
    }
    c.append(sectionTitle("Твои исполнители"), g);
  }

  if (playlists.length) {
    const g = gridEl();
    for (const p of playlists) {
      if (!p) continue;
      g.append(card({
        title: p.name,
        subtitle: p.owner ? p.owner.display_name : "Плейлист",
        image: imageOf(p),
        onClick: () => openPlaylist(p.id)
      }));
    }
    c.append(sectionTitle("Твои плейлисты"), g);
  }
}

async function renderSearchView() {
  if (!searchQuery) {
    const c = content();
    c.innerHTML = "";
    const g = document.createElement("h1");
    g.className = "greeting";
    g.textContent = "Поиск";
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "Найди треки, исполнителей, альбомы и плейлисты.";
    c.append(g, p);
    return;
  }
  showLoading();
  const seq = ++searchSeq;
  const data = await api("/search?" + new URLSearchParams({
    q: searchQuery,
    type: "track,artist,album,playlist",
    limit: "10"
  }));
  if (seq !== searchSeq) return;

  const c = content();
  c.innerHTML = "";
  c.append(sectionTitle('Результаты по запросу "' + searchQuery + '"'));

  const artists = data.artists ? data.artists.items : [];
  const albums = data.albums ? data.albums.items : [];
  const pls = data.playlists ? data.playlists.items : [];
  const tracks = data.tracks ? data.tracks.items : [];

  if (artists.length) {
    const g = gridEl();
    for (const a of artists) {
      if (!a) continue;
      g.append(card({
        title: a.name,
        subtitle: "Исполнитель",
        image: imageOf(a),
        round: true,
        onClick: () => openArtist(a.id)
      }));
    }
    c.append(sectionTitle("Исполнители"), g);
  }

  if (albums.length) {
    const g = gridEl();
    for (const al of albums) {
      if (!al) continue;
      const year = al.release_date ? al.release_date.slice(0, 4) : "";
      g.append(card({
        title: al.name,
        subtitle: (year ? year + " • " : "") + (al.album_type || "альбом"),
        image: imageOf(al),
        onClick: () => openAlbum(al.id)
      }));
    }
    c.append(sectionTitle("Альбомы"), g);
  }

  if (pls.length) {
    const g = gridEl();
    for (const p of pls) {
      if (!p) continue;
      g.append(card({
        title: p.name,
        subtitle: p.owner ? p.owner.display_name : "Плейлист",
        image: imageOf(p),
        onClick: () => openPlaylist(p.id)
      }));
    }
    c.append(sectionTitle("Плейлисты"), g);
  }

  if (tracks.length) {
    c.append(sectionTitle("Треки"));
    c.append(renderTracks(tracks, (i, t) => playTrack(t.uri)));
  }

  if (!artists.length && !albums.length && !pls.length && !tracks.length) {
    c.append(sectionTitle("Ничего не найдено"));
  }
}

async function renderLibrary() {
  showLoading();
  if (!playlists.length) await loadPlaylists();
  const c = content();
  c.innerHTML = "";
  c.append(sectionTitle("Моя библиотека"));

  const g = gridEl();
  g.append(card({
    title: "Любимые треки",
    subtitle: "Плейлист",
    image: "",
    onClick: openLiked
  }));
  for (const p of playlists) {
    if (!p) continue;
    g.append(card({
      title: p.name,
      subtitle: p.owner ? p.owner.display_name : "Плейлист",
      image: imageOf(p),
      onClick: () => openPlaylist(p.id)
    }));
  }
  c.append(g);
}

async function renderPlaylistView(id) {
  showLoading();
  const pl = await api("/playlists/" + id);
  let items = [];
  let forbidden = false;
  try {
    items = await fetchAllPages("/playlists/" + id + "/items?limit=100");
  } catch (e) {
    if (e.status === 403) forbidden = true;
    else throw e;
  }
  const tracks = items.map((e) => (e && (e.item || e.track)) || null);
  const count = tracks.filter(Boolean).length;
  const owner = pl.owner ? pl.owner.display_name : "";

  const c = content();
  c.innerHTML = "";
  c.append(detailHeader({
    image: imageOf(pl),
    kind: "Плейлист",
    title: pl.name,
    sub: forbidden ? owner + " • треки недоступны" : owner + " • " + count + " треков",
    onPlay: () => play({ context_uri: pl.uri })
  }));
  if (forbidden) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "Spotify теперь показывает треки только для плейлистов, которые ты создал или где ты соавтор. Этот плейлист можно включить кнопкой Play, но список недоступен.";
    c.append(p);
    return;
  }
  c.append(renderTracks(tracks, (i) => play({ context_uri: pl.uri, offset: { position: i } })));
}

async function renderAlbumView(id) {
  showLoading();
  const [album, items] = await Promise.all([
    api("/albums/" + id),
    fetchAllPages("/albums/" + id + "/tracks?limit=100")
  ]);
  const year = album.release_date ? album.release_date.slice(0, 4) : "";
  const artists = album.artists ? album.artists.map((a) => a.name).join(", ") : "";
  const c = content();
  c.innerHTML = "";
  c.append(detailHeader({
    image: imageOf(album),
    kind: "Альбом",
    title: album.name,
    sub: artists + " • " + year + " • " + items.length + " треков",
    onPlay: () => play({ context_uri: album.uri })
  }));
  c.append(renderTracks(items, (i) => play({ context_uri: album.uri, offset: { position: i } })));
}

async function renderArtistView(id) {
  showLoading();
  const [artist, albums] = await Promise.all([
    api("/artists/" + id),
    api("/artists/" + id + "/albums?include_groups=album,single&limit=50&market=from_token")
  ]);

  const c = content();
  c.innerHTML = "";
  c.append(detailHeader({
    image: imageOf(artist),
    kind: "Исполнитель",
    title: artist.name,
    sub: "Исполнитель",
    round: true,
    onPlay: () => play({ context_uri: artist.uri })
  }));

  const albumItems = albums && albums.items ? albums.items : [];
  if (albumItems.length) {
    const g = gridEl();
    for (const al of albumItems) {
      if (!al) continue;
      const year = al.release_date ? al.release_date.slice(0, 4) : "";
      g.append(card({
        title: al.name,
        subtitle: (year ? year + " • " : "") + (al.album_type || "альбом"),
        image: imageOf(al),
        onClick: () => openAlbum(al.id)
      }));
    }
    c.append(sectionTitle("Дискография"), g);
  }
}

async function renderLikedView() {
  showLoading();
  let items;
  try {
    items = await fetchAllPages("/me/tracks?limit=50");
  } catch (e) {
    if (e.status === 403) {
      const c = content();
      c.innerHTML = "";
      const p = document.createElement("p");
      p.className = "muted";
      p.textContent = "Нет доступа к любимым трекам. Выйди из аккаунта и войди заново, чтобы выдать нужное разрешение.";
      c.append(p);
      return;
    }
    throw e;
  }
  const tracks = items.map((e) => (e && (e.track || e.item)) || null);
  const uris = tracks.filter(Boolean).map((t) => t.uri);
  const cover = tracks.filter(Boolean).length ? trackArtwork(tracks.find(Boolean)) : "";
  const count = tracks.filter(Boolean).length;

  const c = content();
  c.innerHTML = "";
  c.append(detailHeader({
    image: cover,
    kind: "Плейлист",
    title: "Любимые треки",
    sub: count + " треков",
    onPlay: () => uris.length && play({ uris: uris.slice(0, 100) })
  }));
  c.append(renderTracks(tracks, (i) => play({ uris: uris.slice(i, i + 100) })));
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

function setIcons(playing) {
  const html = playing ? PAUSE_ICON : PLAY_ICON;
  $("playBtn").innerHTML = html;
  $("npPlay").innerHTML = html;
}

function renderNowPlaying() {
  const np = nowPlaying;
  if (!np) {
    $("trackTitle").textContent = "Не играет";
    $("trackArtist").textContent = "Открой Spotify и включи трек";
    $("cover").style.backgroundImage = "";
    $("npCover").style.backgroundImage = "";
    $("npTitle").textContent = "Не играет";
    $("npArtist").textContent = "Открой Spotify и включи трек";
    setIcons(false);
    $("curTime").textContent = "0:00";
    $("totalTime").textContent = "0:00";
    $("npCur").textContent = "0:00";
    $("npTotal").textContent = "0:00";
    $("progressFill").style.width = "0%";
    $("npProgressFill").style.width = "0%";
    $("deviceName").textContent = "";
    $("shuffleBtn").classList.remove("active");
    $("repeatBtn").classList.remove("active");
    $("npShuffle").classList.remove("active");
    $("npRepeat").classList.remove("active");
    return;
  }
  const item = np.item;
  const subtitle = artistNames(item) || (item.show ? item.show.name : "Подкаст");
  const art = trackArtwork(item);

  $("trackTitle").textContent = item.name;
  $("trackArtist").textContent = subtitle;
  $("cover").style.backgroundImage = art ? 'url("' + art + '")' : "";
  $("npTitle").textContent = item.name;
  $("npArtist").textContent = subtitle;
  $("npCover").style.backgroundImage = art ? 'url("' + art + '")' : "";

  setIcons(np.is_playing);
  $("deviceName").textContent = np.device ? "Устройство: " + np.device.name : "";
  $("shuffleBtn").classList.toggle("active", !!np.shuffle_state);
  $("npShuffle").classList.toggle("active", !!np.shuffle_state);
  const repeatOn = np.repeat_state && np.repeat_state !== "off";
  $("repeatBtn").classList.toggle("active", repeatOn);
  $("npRepeat").classList.toggle("active", repeatOn);

  if (np.device && np.device.volume_percent != null) {
    lastVolume = np.device.volume_percent;
    if (!draggingVolume) $("volume").value = lastVolume;
  }
  updateLikeState();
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
    $("npProgressFill").style.width = pct + "%";
  }
  $("curTime").textContent = fmtTime(position);
  $("totalTime").textContent = fmtTime(duration);
  $("npCur").textContent = fmtTime(position);
  $("npTotal").textContent = fmtTime(duration);
}

async function updateLikeState() {
  const item = nowPlaying && nowPlaying.item;
  if (!item || item.type === "episode" || !item.uri) {
    currentTrackId = null;
    currentTrackSaved = false;
    updateHeartUI();
    return;
  }
  if (item.uri === currentTrackId) return;
  currentTrackId = item.uri;
  try {
    const res = await api("/me/library/contains?uris=" + encodeURIComponent(item.uri));
    currentTrackSaved = !!(res && res[0]);
  } catch (e) {
    currentTrackSaved = false;
  }
  updateHeartUI();
}

function updateHeartUI() {
  $("npLike").classList.toggle("active", currentTrackSaved);
}

async function toggleLike() {
  if (!currentTrackId) {
    toast("Нет активного трека");
    return;
  }
  try {
    const q = "/me/library?uris=" + encodeURIComponent(currentTrackId);
    if (currentTrackSaved) {
      await api(q, { method: "DELETE" });
    } else {
      await api(q, { method: "PUT" });
    }
    currentTrackSaved = !currentTrackSaved;
    updateHeartUI();
    toast(currentTrackSaved ? "Добавлено в любимые" : "Удалено из любимых");
  } catch (e) {
    toast(e.message);
  }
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

async function play(body, retry) {
  if (retry === undefined) retry = true;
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
    if (nowPlaying.is_playing) await api("/me/player/pause", { method: "PUT" });
    else await api("/me/player/play", { method: "PUT" });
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
    $("npShuffle").classList.toggle("active", next);
  } catch (e) { toast(e.message); }
}

async function cycleRepeat() {
  const order = ["off", "context", "track"];
  const current = nowPlaying && nowPlaying.repeat_state ? nowPlaying.repeat_state : "off";
  const next = order[(order.indexOf(current) + 1) % order.length];
  try {
    await api("/me/player/repeat?state=" + next, { method: "PUT" });
    if (nowPlaying) nowPlaying.repeat_state = next;
    const on = next !== "off";
    $("repeatBtn").classList.toggle("active", on);
    $("npRepeat").classList.toggle("active", on);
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

function openNowView() {
  $("nowView").classList.remove("hidden");
  renderNowPlaying();
}

function closeNowView() {
  $("nowView").classList.add("hidden");
}

function bindEvents() {
  $("loginBtn").addEventListener("click", login);
  $("logoutBtn").addEventListener("click", logout);
  $("playBtn").addEventListener("click", togglePlay);
  $("npPlay").addEventListener("click", togglePlay);
  $("nextBtn").addEventListener("click", nextTrack);
  $("npNext").addEventListener("click", nextTrack);
  $("prevBtn").addEventListener("click", previousTrack);
  $("npPrev").addEventListener("click", previousTrack);
  $("shuffleBtn").addEventListener("click", toggleShuffle);
  $("npShuffle").addEventListener("click", toggleShuffle);
  $("repeatBtn").addEventListener("click", cycleRepeat);
  $("npRepeat").addEventListener("click", cycleRepeat);
  $("npLike").addEventListener("click", toggleLike);
  $("backBtn").addEventListener("click", goBack);
  $("openNow").addEventListener("click", openNowView);
  $("closeNow").addEventListener("click", closeNowView);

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
  $("npProgressTrack").addEventListener("click", (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    seekTo((e.clientX - rect.left) / rect.width);
  });

  const search = $("search");
  search.addEventListener("input", () => {
    searchQuery = search.value.trim();
    clearTimeout(searchTimer);
    if (currentView.type !== "search") {
      navigate({ type: "search" }, { reset: true });
      return;
    }
    searchTimer = setTimeout(() => renderSearchView(), 400);
  });

  document.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      if (tab === "home") {
        search.value = "";
        searchQuery = "";
        navigate({ type: "home" }, { reset: true });
      } else if (tab === "search") {
        navigate({ type: "search" }, { reset: true });
      } else {
        navigate({ type: "library" }, { reset: true });
      }
    });
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshState();
  });
}

function hasRequiredScopes() {
  if (!tokens || !tokens.scope) return false;
  const have = tokens.scope.split(" ");
  return cfg.scopes.every((s) => have.indexOf(s) !== -1);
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
    if (tokens && !hasRequiredScopes()) {
      tokens = null;
      localStorage.removeItem(TOKEN_KEY);
      showError("Обновились права доступа. Нажми «Войти» заново — так включатся любимые треки и рекомендации.");
      return;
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
  $("bottomnav").classList.remove("hidden");
  try {
    const me = await api("/me");
    renderUser(me);
    await loadPlaylists();
    await renderHome();
  } catch (e) {
    showError(e.message);
    return;
  }
  await refreshState();
  setInterval(refreshState, 1500);
  setInterval(tickProgress, 250);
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

init();
