// ==========================
// CONFIG & GLOBAL STATE
// ==========================
const WORKER_URL = "https://gptapiv2.barney-willis2.workers.dev";

// AUTH STATE
// We no longer use a plain prompt() for userId.
// Instead we store a proper auth token and userId from login.
let authToken = localStorage.getItem("authToken") || null;
let userId    = localStorage.getItem("userId")    || null;

let chats = [];
let currentIndex = null;
let currentProvider = localStorage.getItem("chat_provider") || "openai";
let currentModel    = localStorage.getItem("chat_model")    || "gpt-5.5-2026-04-23";

// ==========================
// ANDROID BRIDGE & MODEL CATALOG
// ==========================
// Inside the Android app, window.OrionNative supplies theme, text size and the
// model list from the native Settings screen. In a normal browser it is absent
// and the same settings are kept in localStorage and edited in the web dialog.
const Native = window.OrionNative || null;
const nativeSettings = (() => {
  if (!Native) return null;
  let parsed = null;
  let failure = "";
  try {
    parsed = JSON.parse(Native.getSettings());
    if (parsed && parsed.error) failure = parsed.error;
  } catch (e) {
    failure = String(e);
  }
  if (failure) {
    // Make a broken bridge obvious instead of silently using the built-in list.
    document.addEventListener("DOMContentLoaded", () => {
      const banner = document.createElement("div");
      banner.textContent = `Android settings unavailable: ${failure}`;
      banner.style.cssText = "position:fixed;left:0;right:0;bottom:0;z-index:99999;" +
        "padding:8px 12px;background:#b00020;color:#fff;font:12px sans-serif";
      document.body.appendChild(banner);
    });
    return null;
  }
  return parsed;
})();

// Response style and reasoning level are sent to the Worker as `style` and `reasoning`.
const STYLE_PRESETS = {
  default: "",
  concise: "Answer briefly and directly. Skip preamble, apologies and recaps. Prefer short sentences.",
  bullets: "Format answers as short bullet points, one idea per line. Avoid long paragraphs.",
  caveman: "Respond tersely. Drop filler words, greetings and hedging. Keep all technical facts, code, numbers and commands exact. Sentence fragments are fine."
};
// In the Android app the native Settings screen supplies these; in a browser they
// come from the Settings dialog and are kept in localStorage.
function currentStyleText() {
  if (nativeSettings) return nativeSettings.style || "";
  const key = localStorage.getItem("response_style") || "default";
  return key === "custom"
    ? (localStorage.getItem("custom_style") || "").trim()
    : (STYLE_PRESETS[key] || "");
}
function currentReasoning() {
  return nativeSettings
    ? (nativeSettings.reasoning || "default")
    : (localStorage.getItem("reasoning") || "default");
}
// Extra fields the Worker reads: `style` (reply instruction) and `reasoning` (low/medium/high).
function extraFields() {
  const out = {};
  const styleText = currentStyleText();
  const reasoning = currentReasoning();
  if (styleText) out.style = styleText;
  if (reasoning !== "default") out.reasoning = reasoning;
  return out;
}
const MODEL_PROVIDERS = [
  { key: "openai",     label: "OpenAI",     icon: "chatgptIcon" },
  { key: "anthropic",  label: "Anthropic",  icon: "claudeIcon" },
  { key: "gemini",     label: "Google",     icon: "geminiIcon" },
  { key: "openrouter", label: "OpenRouter", icon: "openrouterIcon" }
];

const DEFAULT_MODELS = [
  { provider: "openai",     id: "gpt-6.2-astra",             name: "GPT 6.2 Astra" },
  { provider: "openai",     id: "gpt-6.2-sol",               name: "GPT 6.2 Sol" },
  { provider: "openai",     id: "gpt-6.1-terra",             name: "GPT 6.1 Terra" },
  { provider: "openai",     id: "gpt-6-luna",                name: "GPT 6 Luna" },
  { provider: "anthropic",  id: "claude-opus-5-5",           name: "Claude Opus 5.5" },
  { provider: "anthropic",  id: "claude-sonnet-5-5",         name: "Claude Sonnet 5.5" },
  { provider: "anthropic",  id: "claude-haiku-5-5",          name: "Claude Haiku 5.5" },
  { provider: "gemini",     id: "gemini-4-argon",            name: "Gemini 4 Argon" },
  { provider: "gemini",     id: "gemini-3.8-flash",          name: "Gemini 3.8 Flash" },
  { provider: "gemini",     id: "gemini-3.6-flash",          name: "Gemini 3.6 Flash" },
  { provider: "openrouter", id: "free-model",                name: "OpenRouter Free" }
];

// Keeps only well-formed entries for providers the picker can show.
function cleanCatalog(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(m => m && typeof m.id === "string" && m.id &&
    typeof m.name === "string" && MODEL_PROVIDERS.some(p => p.key === m.provider));
}

function loadModelCatalog() {
  const fromNative = nativeSettings ? cleanCatalog(nativeSettings.models) : [];
  if (fromNative.length) return fromNative;
  try {
    const saved = cleanCatalog(JSON.parse(localStorage.getItem("model_catalog")));
    if (saved.length) return saved;
  } catch (e) { /* fall through to defaults */ }
  return DEFAULT_MODELS.map(m => ({ ...m }));
}

let modelCatalog = loadModelCatalog();
// Epoch ms of the last edit to the list; 0 means the built-in list.
let modelsUpdatedAt = nativeSettings
  ? Number(nativeSettings.modelsUpdatedAt) || 0
  : Number(localStorage.getItem("model_catalog_updated")) || 0;

// Controls the in-flight request so the user can stop a hanging model
let activeAbortController = null;

// ==========================
// DOM READY
// ==========================
document.addEventListener("DOMContentLoaded", () => {

  // ==========================
  // DOM ELEMENT REFERENCES
  // ==========================
  const chatListEl    = document.getElementById("chatList");
  const chatSearchEl  = document.getElementById("chatSearch");
  const messagesEl    = document.getElementById("messages");
  const chatTitleEl   = document.getElementById("chatTitle");
  const inputEl       = document.getElementById("input");
  const sidebarEl        = document.querySelector(".sidebar");
  const toggleSidebarBtn = document.getElementById("toggleSidebarBtn");
  const modelSelector    = document.getElementById("modelSelector");
  const logoutBtn     = document.getElementById("settingsLogoutBtn");

// ==========================================
// KEYBOARD ADAPTABILITY (MOBILE)
// ==========================================
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', () => {
    // Dynamically size the body to fit the screen above the keyboard
    document.body.style.height = `${window.visualViewport.height}px`;
    
    // Smoothly scroll active input into view
    const activeEl = document.activeElement;
    if (activeEl && (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT')) {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  });
}
	
// ============================
// FILE ATTACHMENTS
// ============================
const ALLOWED_TYPES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp",
  "application/pdf", "text/plain", "text/markdown"
]);
const MAX_FILE_SIZE = 8 * 1024 * 1024; // 15MB

// Pending attachments for the NEXT message. Each: { r2Key, filename, contentType, previewUrl }
let pendingAttachments = [];

const fileInputEl = document.getElementById("fileInput");
const attachBtnEl  = document.getElementById("attachBtn");
const chipsEl      = document.getElementById("attachmentChips");

attachBtnEl.addEventListener("click", () => fileInputEl.click());

fileInputEl.addEventListener("change", async (e) => {
  const files = Array.from(e.target.files || []);
  fileInputEl.value = ""; // reset so same file can be re-picked
  for (const file of files) {
    await handleFileSelect(file);
  }
});

// ===== DRAG-AND-DROP SUPPORT =====
const dropZone = document.querySelector(".input-area");

// Prevent the browser from opening dropped files
["dragenter", "dragover", "dragleave", "drop"].forEach(evt => {
  dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
});

// Highlight while dragging over
["dragenter", "dragover"].forEach(evt => {
  dropZone.addEventListener(evt, () => dropZone.classList.add("drag-over"));
});
["dragleave", "drop"].forEach(evt => {
  dropZone.addEventListener(evt, () => dropZone.classList.remove("drag-over"));
});

// Handle the drop — reuse your EXACT same pipeline as the file picker
dropZone.addEventListener("drop", async (e) => {
  const files = Array.from(e.dataTransfer?.files || []);
  for (const file of files) {
    await handleFileSelect(file);
  }
});
  
// ===== END DRAG-AND-DROP =====
  
async function handleFileSelect(file) {
  let type = file.type;
  if (!type && /\.md$/i.test(file.name)) type = "text/markdown";
  if (!type && /\.txt$/i.test(file.name)) type = "text/plain";

  if (!ALLOWED_TYPES.has(type)) {
    alert(`Unsupported file type: ${file.name} (${type || "unknown"})`);
    return;
  }
  if (file.size > MAX_FILE_SIZE) {
    alert(`File too large: ${file.name} (max 15MB)`);
    return;
  }

  const tempId = "tmp_" + Math.random().toString(36).slice(2);
  const previewUrl = type.startsWith("image/") ? URL.createObjectURL(file) : null;
  const placeholder = {
    tempId, filename: file.name, contentType: type,
    previewUrl, r2Key: null, uploading: true
  };
  pendingAttachments.push(placeholder);
  renderChips();

  try {
    const uploaded = await uploadFile(file);
    placeholder.r2Key = uploaded.r2Key;
    placeholder.uploading = false;
    renderChips();
  } catch (err) {
    console.error("Upload failed:", err);
    alert(`Upload failed for ${file.name}: ${err.message}`);
    pendingAttachments = pendingAttachments.filter(a => a.tempId !== tempId);
    renderChips();
  }
}

async function uploadFile(file) {
  if (!authToken) {
    throw new Error("Not logged in or missing auth token");
  }

  const form = new FormData();
  form.append("file", file);

  const res = await fetch(`${WORKER_URL}/upload`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${authToken}`
    },
    body: form
  });

  if (res.status === 401) {
    await handleUnauthorized();
    throw new Error("Unauthorized");
  }

  const raw = await res.text();
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`Invalid JSON from upload: ${raw}`);
  }

  if (!res.ok) {
    throw new Error(data.detail || data.error || `Upload returned ${res.status}`);
  }

  return data;
}

function renderChips() {
  chipsEl.innerHTML = "";
  pendingAttachments.forEach((att) => {
    const chip = document.createElement("div");
    chip.className = "chip" + (att.uploading ? " uploading" : "");

    if (att.previewUrl) {
      const img = document.createElement("img");
      img.src = att.previewUrl;
      chip.appendChild(img);
    } else {
      const icon = document.createElement("span");
      icon.textContent = att.contentType === "application/pdf" ? "📄" : "📝";
      chip.appendChild(icon);
    }

    const name = document.createElement("span");
    name.className = "chip-name";
    name.textContent = att.uploading ? `${att.filename} (uploading…)` : att.filename;
    chip.appendChild(name);

    if (!att.uploading) {
      const remove = document.createElement("button");
      remove.className = "chip-remove";
      remove.type = "button";
      remove.textContent = "✕";
      remove.addEventListener("click", () => {
        if (att.previewUrl) URL.revokeObjectURL(att.previewUrl);
        pendingAttachments = pendingAttachments.filter(a => a !== att);
        renderChips();
      });
      chip.appendChild(remove);
    }

    chipsEl.appendChild(chip);
  });
}
  
// ==========================
// LOGOUT MODAL
// ==========================
const logoutModal = document.getElementById('logoutModal');
const modalCancel = document.getElementById('modalCancel');
const modalConfirm = document.getElementById('modalConfirm');

// Open modal
logoutBtn.addEventListener("click", () => {
  logoutModal.classList.add('active');
});

// Close modal on cancel
modalCancel.addEventListener('click', () => {
  logoutModal.classList.remove('active');
});

// Close modal if clicking outside the box
logoutModal.addEventListener('click', (e) => {
  if (e.target === logoutModal) {
    logoutModal.classList.remove('active');
  }
});
  
  // ==========================
  // AUTH MODAL LOGIC
  // ==========================
  function showAuthModal() {
    document.getElementById("authModal").classList.remove("hidden");
  }
  
  function hideAuthModal() {
    document.getElementById("authModal").classList.add("hidden");
  }
  
async function initAuth() {
  if (authToken && userId) {
    hideAuthModal();
    return true;
  }

  showAuthModal();

  // ✅ Clone elements to wipe any old event listeners
  const oldSubmitBtn = document.getElementById("authSubmitBtn");
  const submitBtn = oldSubmitBtn.cloneNode(true);
  oldSubmitBtn.parentNode.replaceChild(submitBtn, oldSubmitBtn);

 // ✅ Reset button state in case it was left disabled from previous login
  submitBtn.disabled    = false;
  submitBtn.textContent = "Sign In";
  
  const oldTabLogin = document.getElementById("tabLogin");
  const tabLogin = oldTabLogin.cloneNode(true);
  oldTabLogin.parentNode.replaceChild(tabLogin, oldTabLogin);

  const oldTabRegister = document.getElementById("tabRegister");
  const tabRegister = oldTabRegister.cloneNode(true);
  oldTabRegister.parentNode.replaceChild(tabRegister, oldTabRegister);

  const oldPasswordEl = document.getElementById("authPassword");
  const passwordEl = oldPasswordEl.cloneNode(true);
  oldPasswordEl.parentNode.replaceChild(passwordEl, oldPasswordEl);

  const inviteEl  = document.getElementById("authInvite");
  inviteEl.style.display = "none";   // only shown on the Register tab
  const errorEl   = document.getElementById("authError");
  const titleEl   = document.getElementById("authModalTitle");
  const subtitleEl = document.getElementById("authModalSubtitle");

  return new Promise((resolve) => {
    let mode = "login";

    tabLogin.addEventListener("click", () => {
      mode = "login";
      inviteEl.style.display = "none";
      tabLogin.classList.add("active");
      tabRegister.classList.remove("active");
      submitBtn.textContent  = "Sign In";
      titleEl.textContent    = "Welcome Back";
      subtitleEl.textContent = "Sign in to access your chats";
      errorEl.textContent    = "";
    });

    tabRegister.addEventListener("click", () => {
      mode = "register";
      inviteEl.style.display = "";
      tabRegister.classList.add("active");
      tabLogin.classList.remove("active");
      submitBtn.textContent  = "Create Account";
      titleEl.textContent    = "Create Account";
      subtitleEl.textContent = "Register to save your chats";
      errorEl.textContent    = "";
    });

    submitBtn.addEventListener("click", async () => {
      const username = document.getElementById("authUsername").value.trim();
      const password = document.getElementById("authPassword").value.trim();
      const inviteCode = inviteEl.value.trim();
      errorEl.textContent = "";

      if (!username || !password) {
        errorEl.textContent = "Please enter a username and password.";
        return;
      }
      if (mode === "register" && !inviteCode) {
        errorEl.textContent = "Please enter your invite code.";
        return;
      }

      submitBtn.disabled    = true;
      submitBtn.textContent = "Please wait…";

      try {
        const endpoint = mode === "login" ? "/login" : "/register";
        const res = await fetch(`${WORKER_URL}${endpoint}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(mode === "register" ? { username, password, inviteCode } : { username, password }),
        });

        const data = await res.json();

        if (!res.ok) {
          throw new Error(data.error || "Something went wrong.");
        }

        if (mode === "register") {
          errorEl.style.color = "green";
          errorEl.textContent = "Account created! Signing you in…";

          const loginRes = await fetch(`${WORKER_URL}/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username, password }),
          });
          const loginData = await loginRes.json();
          if (!loginRes.ok) throw new Error(loginData.error || "Login failed.");

          authToken = loginData.token;
          userId    = loginData.userId;
        } else {
          authToken = data.token;
          userId    = data.userId;
        }

        localStorage.setItem("authToken", authToken);
        localStorage.setItem("userId",    userId);

        hideAuthModal();
        resolve(true);

      } catch (err) {
        errorEl.style.color   = "";
        errorEl.textContent   = err.message;
        submitBtn.disabled    = false;
        submitBtn.textContent = mode === "login" ? "Sign In" : "Create Account";
      }
    });

    // ✅ Use cloned passwordEl here, not getElementById
    passwordEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submitBtn.click();
    });
  });
}

// The Worker answers {"error":"Unauthorized — please log in"} when the login is
// no longer valid. A 401 can also be a provider rejecting its API key, passed
// through by the Worker; that must show its message, not the login box.
const LOGIN_EXPIRED_RE = /please log in/i;

async function isLoginExpired(res) {
  if (res.status !== 401) return false;
  try {
    return LOGIN_EXPIRED_RE.test(await res.clone().text());
  } catch (e) {
    return true; // body unreadable: assume the login is the problem
  }
}

async function handleUnauthorized() {
  authToken = null;
  userId = null;
  localStorage.removeItem("authToken");
  localStorage.removeItem("userId");
  await initAuth();
}

// Confirm logout (also called when the native Settings screen requests one)
async function performLogout() {
  logoutModal.classList.remove('active');
  document.getElementById("settingsModal").classList.remove("active");

  authToken    = null;
  userId       = null;
  chats        = [];
  currentIndex = null;

  localStorage.removeItem("authToken");
  localStorage.removeItem("userId");
  localStorage.removeItem("secure_chat_chats");
  localStorage.removeItem("secure_chat_index");

  document.getElementById("messages").innerHTML    = "";
  document.getElementById("chatList").innerHTML    = "";
  const DEFAULT_CHAT_TITLE = "Sulis Intelligence Messages";
  document.getElementById("chatTitle").textContent = DEFAULT_CHAT_TITLE;

  document.getElementById("authModalTitle").textContent    = "Welcome Back";
  document.getElementById("authModalSubtitle").textContent = "Sign in to access your chats";
  document.getElementById("authError").textContent         = "";
  document.getElementById("authUsername").value            = "";
  document.getElementById("authPassword").value            = "";
  document.getElementById("tabLogin").classList.add("active");
  document.getElementById("tabRegister").classList.remove("active");

  const authed = await initAuth(); // ← await it
  if (!authed) return;

  // ← re-fetch chats after login
  try {
    const res = await fetch(`${WORKER_URL}/load?userId=${encodeURIComponent(userId)}`, {
      headers: { "Authorization": `Bearer ${authToken}` }
    });
    if (res.ok) {
      const workerChats = await res.json();
      if (Array.isArray(workerChats) && workerChats.length) {
        chats = workerChats;
        currentIndex = 0;
        saveChats();
      }
    }
  } catch (e) {
    console.warn("Could not reload chats after login:", e);
  }

  renderChatList();
  renderMessages();
}
modalConfirm.addEventListener("click", performLogout);
  
  // ── NEW: Model Sheet elements ──────────────────────────
  const modelSheet         = document.getElementById('modelSheet');
  const modelSheetBackdrop = document.getElementById('modelSheetBackdrop');
  const closeModelSheetBtn = document.getElementById('closeModelSheetBtn');
  const modelSheetList     = document.getElementById('modelSheetList');
  // ───────────────────────────────────────────────────────

  // ==========================
  // INPUT AUTO RESIZE
  // ==========================
  function autoResize() {
    inputEl.style.height = "auto";
    inputEl.style.height = Math.min(inputEl.scrollHeight, 200) + "px";
  }
  inputEl.addEventListener("input", autoResize);
  autoResize();

  const backdropEl = document.createElement("div");
  backdropEl.className = "sidebar-backdrop";
  document.body.appendChild(backdropEl);

  const scrollTopBtn = document.getElementById("scrollTopBtn");
  const scrollBottomBtn = document.getElementById("scrollBottomBtn");
  const inputArea    = document.querySelector(".input-area");
  const textarea     = inputArea.querySelector("textarea");

 // ==========================
// SCROLL BUTTONS
// ==========================
function updateScrollBtnPosition() {
  const inputHeight = inputArea.offsetHeight;
  const bottom = (inputHeight + 20) + "px";

  scrollTopBtn.style.bottom = bottom;
  scrollBottomBtn.style.bottom = bottom;
}

updateScrollBtnPosition();

textarea.addEventListener("input", () => {
  requestAnimationFrame(updateScrollBtnPosition);
});

window.addEventListener("resize", () => {
  requestAnimationFrame(updateScrollBtnPosition);
});

// Automatically update when input area grows/shrinks
const inputResizeObserver = new ResizeObserver(() => {
  requestAnimationFrame(updateScrollBtnPosition);
});

inputResizeObserver.observe(inputArea);

let lastScrollTop = 0;

messagesEl.addEventListener("scroll", () => {
  updateScrollBtnPosition();

  const distanceFromTop = messagesEl.scrollTop;
  const distanceFromBottom =
    messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
  const canScroll = messagesEl.scrollHeight > messagesEl.clientHeight;

  if (!canScroll) {
    scrollTopBtn.style.display = "none";
    scrollBottomBtn.style.display = "none";
  } else if (distanceFromTop <= 50) {
    scrollTopBtn.style.display = "none";
    scrollBottomBtn.style.display = "flex";
  } else if (distanceFromBottom <= 50) {
    scrollTopBtn.style.display = "flex";
    scrollBottomBtn.style.display = "none";
  } else {
    const isScrollingUp = messagesEl.scrollTop < lastScrollTop;

    if (isScrollingUp) {
      scrollTopBtn.style.display = "none";
      scrollBottomBtn.style.display = "flex";
    } else {
      scrollTopBtn.style.display = "flex";
      scrollBottomBtn.style.display = "none";
    }
  }

  lastScrollTop = messagesEl.scrollTop;
});

scrollTopBtn.addEventListener("click", () => {
  messagesEl.scrollTo({ top: 0, behavior: "smooth" });
});

scrollBottomBtn.addEventListener("click", () => {
  messagesEl.scrollTo({
    top: messagesEl.scrollHeight,
    behavior: "smooth"
  });
});

setTimeout(() => {
  updateScrollBtnPosition();
  messagesEl.dispatchEvent(new Event("scroll"));
}, 100);

const hamburgerIcon = toggleSidebarBtn.querySelector(".hide-icon");
const chevronIcon = toggleSidebarBtn.querySelector(".show-icon");

  // ==========================
  // UTILITY FUNCTIONS
  // ==========================
  function escapeHTML(str) {
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function extractAnswer(data) {
    return (
      data?.output_text ||
      data?.output?.[0]?.content?.[0]?.text ||
      data?.content?.[0]?.text ||
      data?.detail ||
      data?.error ||
      "No response"
    );
  }
  
// Turns [label](url) and bare http(s) URLs in already-escaped text into links.
function linkify(escaped) {
  const stash = [];
  const hold = (html) => { stash.push(html); return "\u0000" + (stash.length - 1) + "\u0000"; };
  const anchor = (url, label) =>
    `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;

  let out = escaped.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (m, label, url) => hold(anchor(url, label)));

  out = out.replace(/https?:\/\/[^\s<]*[^\s<.,;:!?)\]]/g, (url) => {
    // Keep escaped quote/angle entities that trail the URL outside the link.
    const tail = (url.match(/(?:&quot;|&#39;|&#x27;|&gt;|&lt;)+$/) || [""])[0];
    const clean = tail ? url.slice(0, -tail.length) : url;
    return hold(anchor(clean, clean)) + tail;
  });

  return out.replace(/\u0000(\d+)\u0000/g, (m, i) => stash[Number(i)]);
}

function renderMessageContent(content) {
  const FENCE = String.fromCharCode(96, 96, 96);
  const fenceRegex = new RegExp(FENCE + "(\\w*\\n[\\s\\S]*?)\\n" + FENCE, "g");
  const countRegex = new RegExp(FENCE, "g");

  const tickCount = (content.match(countRegex) || []).length;
  if (tickCount % 2 !== 0) {
    content = content + "\n" + FENCE;
  }

  const parts = content.split(fenceRegex);
  let html = "";

  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      const escaped = linkify(escapeHTML(parts[i])).replace(/\n/g, "<br>");
      if (escaped.trim()) {
        html += `<div class="msg-paragraph">${escaped}</div>`;
      }
    } else {
      let code = parts[i].trim();
      const firstNewline = code.indexOf("\n");
      let lang = "";
      if (firstNewline !== -1) {
        const firstLine = code.substring(0, firstNewline).trim();
        if (/^\w+$/.test(firstLine)) {
          lang = firstLine;
          code = code.substring(firstNewline + 1);
        }
      }

      const id = "code-" + Math.random().toString(36).substring(2, 9);
      html += `
        <div class="code-block-wrapper">
          <div class="code-lang-label">${lang || "code"}</div>
          <button class="copy-code-btn" data-target="${id}">Copy</button>
          <pre><code id="${id}">${escapeHTML(code)}</code></pre>
        </div>`;
    }
  }

  return html;
}
// ==========================
// SIDEBAR - OPEN / CLOSE / TOGGLE
// ==========================
  function openSidebar() {
    if (window.innerWidth <= 768) {
      sidebarEl.classList.add("open");
      backdropEl.classList.add("visible");
    } else {
      sidebarEl.classList.remove("collapsed");
    }
    hamburgerIcon.classList.add("hidden");
    chevronIcon.classList.remove("hidden");
  }

  function closeSidebar() {
    if (window.innerWidth <= 768) {
      sidebarEl.classList.remove("open");
      backdropEl.classList.remove("visible");
    } else {
      sidebarEl.classList.add("collapsed");
    }
    hamburgerIcon.classList.remove("hidden");
    chevronIcon.classList.add("hidden");
  }

  function setInitialState() {
    if (window.innerWidth <= 768) {
      closeSidebar();
    } else {
      openSidebar();
      backdropEl.classList.remove("visible");
    }
  }
  setInitialState();

  toggleSidebarBtn.addEventListener("click", () => {
    if (window.innerWidth <= 768) {
      if (sidebarEl.classList.contains("open")) {
        closeSidebar();
      } else {
        openSidebar();
      }
    } else {
      if (sidebarEl.classList.contains("collapsed")) {
        openSidebar();
      } else {
        closeSidebar();
      }
    }
  });

  backdropEl.addEventListener("click", closeSidebar);

// ==========================
// SIDEBAR - SWIPE TO OPEN / CLOSE (MOBILE)
// ==========================
  let touchStartX = 0;
  document.addEventListener("touchstart", e => {
    if (window.innerWidth > 768) return;
    touchStartX = e.changedTouches[0].screenX;
  });
  document.addEventListener("touchend", e => {
    if (window.innerWidth > 768) return;
    const touchEndX = e.changedTouches[0].screenX;
    const deltaX = touchEndX - touchStartX;

    if (touchStartX < 50 && deltaX > 60 && !sidebarEl.classList.contains("open")) {
      openSidebar();
    }
    if (deltaX < -60 && sidebarEl.classList.contains("open")) {
      closeSidebar();
    }
  });

// ==========================
// THEME - COLOUR PALETTES
// ==========================
  const palettes = {
    Green: {
      "--color-1": "#94e8b4", //message user colour
      "--color-2": "#72bda3", //message assistant colour
      "--color-3": "#5e8c61", //Banner
      "--color-4": "#4e6151", //I think this is the gradient to message user
      "--color-5": "#3b322c", //I think this is the gradient to message assistant
      "--color-6": "#800000", //Button colour
      "--color-7": "#f30000" //hover over button colour
    },
    Blue: {
      "--color-1": "#6da5f8",
      "--color-2": "#3f5fa3",
      "--color-3": "#2c4f80",
      "--color-4": "#1e3759",
      "--color-5": "#0d1628",
      "--color-6": "#4e1818",
      "--color-7": "#ac3535"
    },
    Purple: {
      "--color-1": "#e3c6ff",
      "--color-2": "#c19df0",
      "--color-3": "#9467bd",
      "--color-4": "#6a4c93",
      "--color-5": "#3e2c41",
      "--color-6": "#007373",
      "--color-7": "#00e9e9"
    },
    Red: {
      "--color-1": "#e07b7b",
      "--color-2": "#b94c4c",
      "--color-3": "#8b0000",
      "--color-4": "#5a0000",
      "--color-5": "#1a0a0a",
      "--color-6": "#008080",
      "--color-7": "#00f3f3"
    },
    Teal: {
      "--color-1": "#7fd7d0",
      "--color-2": "#40a8a0",
      "--color-3": "#006d65",
      "--color-4": "#004944",
      "--color-5": "#0a1c1b",
      "--color-6": "#666699",
      "--color-7": "#9494b8"
    },
    Orange: {
      "--color-1": "#DB7424",
      "--color-2": "#BE5A14",
      "--color-3": "#A8490C",
      "--color-4": "#7A3308",
      "--color-5": "#3E1A05",
      "--color-6": "#800000",
      "--color-7": "#F30000"
    },
    	Amoled: {
	  "--color-1": "#1a1a1a",
	  "--color-2": "#2a2a2a",
	  "--color-3": "#3a3a3a",
	  "--color-4": "#111111",
	  "--color-5": "#000000",
	  "--color-6": "#850046",
	  "--color-7": "#266D69" 
	  },
    // From the Sulis Intelligence design.md (light theme), matches the Android Sulis palette.
    Sulis: {
      "--color-1": "#bdf1e8",
      "--color-2": "#1e5389",
      "--color-3": "#16406e",
      "--color-4": "#102a4c",
      "--color-5": "#060f22",
      "--color-6": "#0e7c74",
      "--color-7": "#0b615c"
    },
  };

// ==========================
// THEME - LIGHT / DARK NEUTRALS
// ==========================
  const neutrals = {
    light: {
      "--bg": "hsl(0 0% 99%)",
      "--surface-1": "hsl(0 0% 98%)",
      "--surface-2": "hsl(0 0% 96%)",
      "--surface-hover": "hsl(0 0% 94%)",
      "--border": "hsl(0 0% 85%)",
      "--text": "hsl(0 0% 10%)",
      "--text-muted": "hsl(0 0% 45%)"
    },
    dark: {
      "--bg": "hsl(0 0% 8%)",
      "--surface-1": "hsl(0 0% 12%)",
      "--surface-2": "hsl(0 0% 16%)",
      "--surface-hover": "hsl(0 0% 20%)",
      "--border": "hsl(0 0% 30%)",
      "--text": "hsl(0 0% 92%)",
      "--text-muted": "hsl(0 0% 70%)"
    }
  };

  let currentPalette = (nativeSettings && nativeSettings.palette) || localStorage.getItem("palette") || "Red";
  let currentMode = nativeSettings
  ? (nativeSettings.dark ? "dark" : "light")
  : (localStorage.getItem("mode") || "light");

  // Material You colours from the Android app; null when a fixed palette is used.
  const dynamicColors = (nativeSettings && nativeSettings.dynamic && nativeSettings.colors) || null;
  let fontScale = nativeSettings
    ? (Number(nativeSettings.fontScale) || 1)
    : (Number(localStorage.getItem("font_scale")) || 1);

function syncAndroidStatusBar() {
  if (!window.OrionNative?.setStatusBar) return;

  const amoled = !dynamicColors && currentPalette === "Amoled";
  const darkUi = currentMode === "dark" || amoled;

  window.OrionNative.setStatusBar(
    amoled ? "#000000" : darkUi ? "#141414" : "#ffffff",
    !darkUi
  );
}
syncAndroidStatusBar();

// ==========================
// THEME - APPLY THEME
// ==========================
  function applyTheme() {
    const root = document.documentElement;
    const palette = palettes[currentPalette] || palettes.Red;
    root.classList.toggle("palette-sulis", currentPalette === "Sulis");
    root.classList.toggle("palette-amoled", currentPalette === "Amoled");
   const neutralSet = neutrals[currentMode];

    for (const [key, value] of Object.entries(palette)) {
      root.style.setProperty(key, value);
    }
    for (const [key, value] of Object.entries(neutralSet)) {
      root.style.setProperty(key, value);
    }

    const amoled = !dynamicColors && currentPalette === "Amoled";
    if (dynamicColors) {
      const dynamicVars = {
        "--color-1": "c1", "--color-2": "c2", "--color-3": "c3", "--color-4": "c4",
        "--color-5": "c5", "--color-6": "c6", "--color-7": "c7",
        "--bg": "bg", "--surface-1": "surface1", "--surface-2": "surface2",
        "--surface-hover": "surfaceHover", "--border": "border",
        "--text": "text", "--text-muted": "textMuted"
      };
      for (const [cssVar, key] of Object.entries(dynamicVars)) {
        root.style.setProperty(cssVar, dynamicColors[key]);
        // body.dark-mode redeclares the neutrals, so set them on body too.
        if (!cssVar.startsWith("--color-")) document.body.style.setProperty(cssVar, dynamicColors[key]);
      }
    }
    root.style.setProperty("--font-scale", String(fontScale));

    document.body.classList.toggle("dark-mode", currentMode === "dark" || amoled);
    document.body.classList.toggle("amoled-mode", amoled);
    document.body.classList.toggle("dynamic-colors", !!dynamicColors);
    document.body.classList.toggle("black-bg", !!(nativeSettings && nativeSettings.blackBg) && !amoled);

      syncAndroidStatusBar();
    
    document.querySelectorAll(".palette-option").forEach(el => {
    el.classList.toggle("active", el.dataset.palette === currentPalette);
  });
	  
    // In the Android app the native Settings screen owns these values.
    if (!Native) {
      localStorage.setItem("palette", currentPalette);
      localStorage.setItem("mode", currentMode);
      localStorage.setItem("font_scale", String(fontScale));
    }
  }

 async function loadChats() {
  try {
    const res = await fetch(`${WORKER_URL}/load?userId=${encodeURIComponent(userId)}`, {
      headers: {
        "Authorization": `Bearer ${authToken}`
      }
    });

    if (res.status === 401) { 
      handleUnauthorized(); 
      return; 
    }

    if (res.ok) {
      const workerChats = await res.json();
      if (Array.isArray(workerChats) && workerChats.length) {
        chats = workerChats;
        currentIndex = 0;
        localStorage.setItem("secure_chat_chats", JSON.stringify(chats));
        localStorage.setItem("secure_chat_index", String(currentIndex));
        return;
      }
    }
  } catch (err) {
    console.warn("Worker load failed, falling back to local:", err);
  }

  const raw = localStorage.getItem("secure_chat_chats");
  const idx = localStorage.getItem("secure_chat_index");
  if (raw) {
    try {
      chats = JSON.parse(raw);
      currentIndex = idx !== null ? Number(idx) : chats.length ? 0 : null;
      await saveChatsToWorker();
    } catch (e) {
      console.warn("Error parsing local chats:", e);
      chats = [];
      createNewChat();
    }
  } else {
    chats = [];
    createNewChat();
  }
}

// ==========================
// SAVE CHATS - LOCAL STORAGE & WORKER
// ==========================
  function saveChats() {
    localStorage.setItem("secure_chat_chats", JSON.stringify(chats));
    localStorage.setItem("secure_chat_index", String(currentIndex));
    saveChatsToWorker();
  }

    async function saveChatsToWorker() {
      if (!userId) return;
      try {
        const res = await fetch(`${WORKER_URL}/save`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${authToken}`
          },
          body: JSON.stringify({ userId, chats }),
        });
        if (res.status === 401) { await handleUnauthorized(); return; }
        if (!res.ok) console.warn("Worker save failed:", await res.text());
      } catch (e) {
        console.warn("Could not reach worker:", e);
      }
    }

  function formatDateTime(date = new Date()) {
    const day = String(date.getDate()).padStart(2, "0");
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const year = date.getFullYear();
    const hours = String(date.getHours()).padStart(2, "0");
    const minutes = String(date.getMinutes()).padStart(2, "0");
    return `${hours}:${minutes}\n${day}/${month}/${year}`;
  }

    async function loadChatsFromWorker() {
      try {
        const res = await fetch(`${WORKER_URL}/load?userId=${encodeURIComponent(userId)}`, {
          headers: {
            "Authorization": `Bearer ${authToken}`
          }
        });
        if (res.status === 401) { await handleUnauthorized(); return; }
        if (!res.ok) return;
        const workerChats = await res.json();
        if (Array.isArray(workerChats) && workerChats.length) {
          chats = workerChats;
          currentIndex = 0;
          renderChatList();
          renderMessages();
        }
      } catch (e) {
        console.warn("Could not load chats from worker:", e);
      }
    }

  function createNewChat() {
    const newChat = { id: Date.now().toString(), title: "New Chat", messages: [], pinned: false };
    chats.unshift(newChat);
    currentIndex = 0;
    saveChats();
    renderChatList();
    renderMessages();
    saveChatsToWorker();
  }

  /**
   * Stop the current generation (if any) so the user can continue using another model.
   * Aborts the fetch request and clears the __TYPING__ placeholder.
   */
  function stopGenerating() {
    if (activeAbortController) {
      activeAbortController.abort();
    }
    // Remove any __TYPING__ message so the UI is unblocked
    if (currentIndex !== null && chats[currentIndex]) {
      const chat = chats[currentIndex];
      chat.messages = chat.messages.filter(m => m.content !== "__TYPING__");
      saveChats();
      renderMessages();
      renderChatList();
    }
  }

  function deleteChat(index) {
    if (index < 0 || index >= chats.length) return;
    chats.splice(index, 1);
    currentIndex = chats.length === 0 ? null : 0;
    saveChats();
    saveChatsToWorker();
    renderChatList();
    renderMessages();
  }

    function togglePin(index) {
      chats[index].pinned = !chats[index].pinned;
    
      // Sort: pinned first, unpinned after — preserve order within each group
      const pinned   = chats.filter(c => c.pinned);
      const unpinned = chats.filter(c => !c.pinned);
      chats = [...pinned, ...unpinned];
    
      // Keep currentIndex pointing to the same chat after re-sort
      currentIndex = chats.findIndex(c => c === chats[0]) ?? 0;
      // Re-find by id to be safe
      const currentId = chats[index]?.id;
      if (currentId) currentIndex = chats.findIndex(c => c.id === currentId);
    
      saveChats();
      renderChatList();
    }
  
// ==========================
// DATA AND STORAGE
// ==========================
function formatBytes(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(1) + " MB";
  if (n >= 1e3) return Math.round(n / 1e3) + " KB";
  return n + " B";
}

async function refreshDataStats() {
  const json = JSON.stringify(chats);
  const messages = chats.reduce((sum, c) => sum + (c.messages ? c.messages.length : 0), 0);
  const lines = [
    `Chats: ${chats.length}`,
    `Messages: ${messages}`,
    `Chat data: ${formatBytes(new Blob([json]).size)}`
  ];
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      if (est && est.usage) lines.push(`Browser storage used: ${formatBytes(est.usage)}`);
    }
  } catch (_) {}
  document.getElementById("dataStats").innerHTML = lines.map(l => `<div>${l}</div>`).join("");
}

function setDataMessage(text) {
  document.getElementById("dataMessage").textContent = text || "";
}

function openDataModal() {
  setDataMessage("");
  refreshDataStats();
  document.getElementById("dataModal").classList.remove("hidden");
}

function closeDataModal() {
  document.getElementById("dataModal").classList.add("hidden");
}

function exportChats() {
  const text = JSON.stringify(chats, null, 2);
  const name = "sulis-chats.json";
  if (window.OrionNative && window.OrionNative.exportFile) {
    window.OrionNative.exportFile(name, text);   // Android file picker
    return;
  }
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setDataMessage("Chats exported.");
}

function importChatsFromText(text) {
  let data = JSON.parse(text);
  // Accept this app's array, or the Android app's export ({ chats: { id: chat } }).
  let incoming = Array.isArray(data) ? data
    : Array.isArray(data.chats) ? data.chats
    : data.chats && typeof data.chats === "object" ? Object.values(data.chats)
    : null;
  if (!incoming) throw new Error("not a chat export");

  let changed = 0;
  for (const c of incoming) {
    if (!c || !c.id || !Array.isArray(c.messages)) continue;
    const i = chats.findIndex(x => x.id === c.id);
    if (i === -1) { chats.push({ pinned: false, ...c }); changed++; }
    else if ((c.updatedAt || 0) > (chats[i].updatedAt || 0)) { chats[i] = { pinned: false, ...c }; changed++; }
  }
  if (currentIndex === null && chats.length) currentIndex = 0;
  saveChats();
  renderChatList();
  renderMessages();
  return changed;
}

function clearAllChats() {
  chats = [{ id: Date.now().toString(), title: "New Chat", messages: [], pinned: false }];
  currentIndex = 0;
  saveChats();
  renderChatList();
  renderMessages();
}

document.getElementById("dataBtn").addEventListener("click", openDataModal);
document.getElementById("dataCloseBtn").addEventListener("click", closeDataModal);
document.getElementById("exportChatsBtn").addEventListener("click", exportChats);
document.getElementById("importChatsBtn").addEventListener("click", () => document.getElementById("importFile").click());
document.getElementById("importFile").addEventListener("change", (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const n = importChatsFromText(String(reader.result));
      setDataMessage(`Imported ${n} chat(s).`);
      refreshDataStats();
    } catch (_) {
      setDataMessage("Import failed: that is not a Sulis chat export.");
    }
  };
  reader.readAsText(file);
});
document.getElementById("clearChatsBtn").addEventListener("click", () => {
  if (!confirm(`Delete all ${chats.length} chats? If chat sync is on, they are also removed from your other devices. Export first if you want a backup.`)) return;
  clearAllChats();
  setDataMessage("Chat history cleared.");
  refreshDataStats();
});

// ==========================
// RENAME CHAT
// ==========================
let renameTarget = null;
function openRename(chat) {
  renameTarget = chat;
  const input = document.getElementById("renameInput");
  input.value = chat.title || "";
  document.getElementById("renameModal").classList.remove("hidden");
  input.focus();
  input.select();
}
function closeRename() {
  renameTarget = null;
  document.getElementById("renameModal").classList.add("hidden");
}
function saveRename() {
  if (renameTarget) {
    renameTarget.title = document.getElementById("renameInput").value.trim() || "Untitled";
    saveChats();
    renderChatList();
  }
  closeRename();
}
document.getElementById("renameCancel").addEventListener("click", closeRename);
document.getElementById("renameSave").addEventListener("click", saveRename);
document.getElementById("renameInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") saveRename();
  if (e.key === "Escape") closeRename();
});
if (chatSearchEl) chatSearchEl.addEventListener("input", () => renderChatList());

function renderChatList() {
  chatListEl.innerHTML = "";

  // Sort: pinned first
  // Search box: match the title or any message in the chat.
  const query = (chatSearchEl ? chatSearchEl.value : "").trim().toLowerCase();
  const matches = (c) => !query
    || (c.title || "").toLowerCase().includes(query)
    || (c.messages || []).some(m => String(m.content || "").toLowerCase().includes(query));

  const pinned   = chats.map((c, i) => ({ chat: c, i })).filter(x => x.chat.pinned && matches(x.chat));
  const unpinned = chats.map((c, i) => ({ chat: c, i })).filter(x => !x.chat.pinned && matches(x.chat));

  if (query && pinned.length === 0 && unpinned.length === 0) {
    const none = document.createElement("div");
    none.className = "chat-section-header";
    none.textContent = "No matching chats";
    chatListEl.appendChild(none);
    return;
  }

  function truncate(str, n) {
    return str.length > n ? str.slice(0, n) + "…" : str;
  }

  const isMobile = window.matchMedia("(max-width: 768px)").matches;
  const titleLimit    = isMobile ? 45 : 70;
  const subtitleLimit = isMobile ? 40 : 60;

  function buildItem({ chat, i }) {
    const item = document.createElement("div");
    item.className = "chat-item" + (i === currentIndex ? " selected" : "");
    if (chat.pinned) item.classList.add("pinned");

    const preview = document.createElement("div");
    preview.className = "chat-preview";

    const title    = truncate(chat.title || "New Chat", titleLimit);
    const subtitle = (chat.messages && chat.messages.length > 0)
      ? truncate(chat.messages[chat.messages.length - 1].content, subtitleLimit)
      : "";

      preview.innerHTML = `
      <div class="chat-title">${title}</div>
      <div class="chat-subtitle">${subtitle}</div>
    `;

    // Pin button
    const pinBtn = document.createElement("button");
    pinBtn.className = "pin-btn" + (chat.pinned ? " active" : "");
    pinBtn.setAttribute("aria-label", chat.pinned ? "Unpin chat" : "Pin chat");
    pinBtn.title = chat.pinned ? "Unpin" : "Pin to top";
    pinBtn.innerHTML = `
     <svg
		xmlns="http://www.w3.org/2000/svg"
		viewBox="0 0 24 24"
		width="14"
		height="14"
		fill="currentColor"
	>
		<path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z" />
	 </svg>
    `;
    pinBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      togglePin(i);
    });

    // Delete button
    const delBtn = document.createElement("button");
    delBtn.className = "delete-btn";
    delBtn.setAttribute("aria-label", "Delete chat");
    delBtn.textContent = "×";
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteChat(i);
    });

    // Long-press (touch) or right-click (mouse) renames the chat.
    let pressTimer = null;
    let longPressed = false;
    const cancelPress = () => { clearTimeout(pressTimer); pressTimer = null; };
    item.addEventListener("touchstart", () => {
      longPressed = false;
      pressTimer = setTimeout(() => { longPressed = true; openRename(chat); }, 600);
    }, { passive: true });
    item.addEventListener("touchmove", cancelPress, { passive: true });
    item.addEventListener("touchend", cancelPress);
    item.addEventListener("touchcancel", cancelPress);
    item.addEventListener("contextmenu", (e) => { e.preventDefault(); openRename(chat); });

    item.addEventListener("click", () => {
      if (longPressed) { longPressed = false; return; }
      const [clicked] = chats.splice(i, 1);

      // Keep pinned chats pinned at top, don't move them
      if (!clicked.pinned) {
        // Insert after all pinned chats
        const firstUnpinned = chats.findIndex(c => !c.pinned);
        if (firstUnpinned === -1) {
          chats.push(clicked);
        } else {
          chats.splice(firstUnpinned, 0, clicked);
        }
        currentIndex = chats.findIndex(c => c.id === clicked.id);
      } else {
        // Put pinned back at original spot (top of pinned)
        chats.unshift(clicked);
        currentIndex = 0;
      }

      saveChats();
      renderChatList();
      renderMessages();
      if (window.innerWidth <= 768) closeSidebar();
    });
	  
	const actionsDiv = document.createElement("div");
	actionsDiv.className = "chat-item-actions";
	
	actionsDiv.appendChild(pinBtn);
	actionsDiv.appendChild(delBtn);
	
	item.appendChild(preview);
	item.appendChild(actionsDiv);
	chatListEl.appendChild(item);
  }

  // Render pinned section
  if (pinned.length > 0) {
    const pinnedHeader = document.createElement("div");
    pinnedHeader.className = "chat-section-header";
    pinnedHeader.textContent = "Pinned";
    chatListEl.appendChild(pinnedHeader);
    pinned.forEach(buildItem);
  }

  // Render unpinned section
  if (unpinned.length > 0) {
    const allHeader = document.createElement("div");
    allHeader.className = "chat-section-header";
    allHeader.textContent = pinned.length > 0 ? "All Chats" : "";
    if (pinned.length > 0) chatListEl.appendChild(allHeader);
    unpinned.forEach(buildItem);
  }
}

function renderMessages() {
  messagesEl.innerHTML = "";
  chatTitleEl.textContent = "Sulis Intelligence Messages";

  if (currentIndex === null || !chats[currentIndex]) {
    messagesEl.innerHTML = `<p class="placeholder">No chats yet. Start a new one!</p>`;
    return;
  }

  const chat = chats[currentIndex];
  if (!chat.messages || !chat.messages.length) {
    messagesEl.innerHTML = `<p class="placeholder">This chat is empty.</p>`;
    return;
  }

const lastAssistantIdx = chat.messages.reduce((last, msg, idx) => {
  return (msg.role === "assistant" && msg.content !== "__TYPING__") ? idx : last;
}, -1);

  chat.messages.forEach((msg, idx) => {
    const wrapper = document.createElement("div");
    wrapper.className = `message-wrapper ${msg.role}`;

    const div = document.createElement("div");
    div.className = `message ${msg.role}`;

    const textDiv = document.createElement("div");
    textDiv.className = "msg-text";

    if (msg.content === "__TYPING__") {
      textDiv.innerHTML = `
        <div class="typing-indicator">
          <span></span><span></span><span></span>
        </div>
      `;
    } else if (msg.role === "assistant") {
      textDiv.innerHTML = renderMessageContent(msg.content);
    } else {
      textDiv.textContent = msg.content;
    }

      const metaDiv = document.createElement("div");
    metaDiv.className = "msg-meta";

    const timeDiv = document.createElement("div");
    timeDiv.className = "msg-time";
    timeDiv.textContent = msg.time || "";
    metaDiv.appendChild(timeDiv);

    if (msg.model && msg.content !== "__TYPING__") {
      const modelDiv = document.createElement("div");
      modelDiv.className = "msg-model";
      modelDiv.textContent = msg.model;
      metaDiv.appendChild(modelDiv);
    }

    // 📎 Show attachment filenames if present
    if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
      const attachDiv = document.createElement("div");
      attachDiv.className = "msg-attachments";
      const names = msg.attachments.map(a => a.filename || "file").join(", ");
      attachDiv.innerHTML = `
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"
          fill="none" stroke="currentColor" stroke-width="2"
          stroke-linecap="round" stroke-linejoin="round" class="attach-icon">
          <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/>
        </svg>${escapeHTML(names)}`;
      metaDiv.appendChild(attachDiv);
    }

    textDiv.appendChild(metaDiv);

    div.appendChild(textDiv);
    wrapper.appendChild(div);

    // Show Stop button while model is thinking (on __TYPING__ message)
    if (msg.content === "__TYPING__") {
      const stopRow = document.createElement("div");
      stopRow.className = "reload-row";

      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.className = "stop-pill";
      stopBtn.title = "Stop generating";
      stopBtn.innerHTML = `
        <svg viewBox="0 0 24 24" width="16" height="16"
             fill="currentColor" stroke="none">
          <rect x="6" y="6" width="12" height="12" rx="2"></rect>
        </svg>
        <span>Stop</span>
      `;
      stopBtn.addEventListener("click", stopGenerating);
      stopRow.appendChild(stopBtn);
      wrapper.appendChild(stopRow);
    }

    if (msg.role === "assistant" && msg.content !== "__TYPING__" && idx === lastAssistantIdx) {
      const reloadRow = document.createElement("div");
      reloadRow.className = "reload-row";

      const reloadBtn = document.createElement("button");
      reloadBtn.type = "button";
      reloadBtn.className = "reload-pill";
      reloadBtn.title = "Retry this response";
      reloadBtn.innerHTML = `
        <svg viewBox="0 0 24 24" width="16" height="16"
             fill="none" stroke="currentColor" stroke-width="2"
             stroke-linecap="round" stroke-linejoin="round">
          <polyline points="23 4 23 10 17 10"></polyline>
          <polyline points="1 20 1 14 7 14"></polyline>
          <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>
        </svg>
        <span>Reload</span>
      `;

      reloadBtn.addEventListener("click", async () => {
  // Remove the assistant message at this specific index
  chat.messages.splice(idx, 1);
  
  // Insert the typing indicator at the SAME position, not the end
  chat.messages.splice(idx, 0, { role: "assistant", content: "__TYPING__", time: formatDateTime() });

  saveChats();
  saveChatsToWorker();
  renderMessages();

  // Create the abort controller so the user can stop a hanging reload
  activeAbortController = new AbortController();

  try {
    const cleanMessages = chat.messages
      .filter(m => m.content !== "__TYPING__")
      .slice(-10)
      .reduce((acc, msg) => {
        if (acc.length > 0 && acc[acc.length - 1].role === msg.role) {
          acc[acc.length - 1] = msg;
        } else {
          acc.push(msg);
        }
        return acc;
      }, []);

    if (cleanMessages.length > 0 && cleanMessages[cleanMessages.length - 1].role !== "user") {
      cleanMessages.pop();
    }

      const res = await fetch(`${WORKER_URL}/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${authToken}`
        },
        
        body: JSON.stringify({
          provider: currentProvider,
          model: currentModel,
          ...extraFields(),
          messages: cleanMessages.map(m => ({
            role: m.role,
            content: m.content,
            ...(m.attachments ? { attachments: m.attachments } : {})
          })),
        }),
        signal: activeAbortController.signal,
      });

    if (await isLoginExpired(res)) { await handleUnauthorized(); return; }
    
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Worker returned ${res.status}: ${errText}`);
    }

    const data = await res.json();
    const answer = extractAnswer(data);

    // Replace at the SAME idx position, not the end
    chat.messages[idx] = {
      role: "assistant",
      content: answer,
      time: formatDateTime(),
      model: modelSelector.options[modelSelector.selectedIndex].text
    };
  } catch (e) {
    // If the user pressed Stop, abort the request and discard the error state
    if (e.name === "AbortError") {
      return;
    }
    // Replace at the SAME idx position on error too
    chat.messages[idx] = {
      role: "assistant",
      content: "Error: " + e.message,
      time: formatDateTime(),
      model: modelSelector.options[modelSelector.selectedIndex].text
    };
  }

  activeAbortController = null;
  saveChats();
  saveChatsToWorker();
  renderMessages();
  renderChatList();
});

      reloadRow.appendChild(reloadBtn);
      wrapper.appendChild(reloadRow);
    }

    messagesEl.appendChild(wrapper);
  });

  messagesEl.querySelectorAll(".copy-code-btn").forEach(btn => {
    btn.addEventListener("click", async () => {
      const targetId = btn.getAttribute("data-target");
      const codeEl = document.getElementById(targetId);
      if (!codeEl) return;
  
      try {
        await navigator.clipboard.writeText(codeEl.textContent);
        const oldText = btn.textContent;
        btn.textContent = "Copied!";
        setTimeout(() => {
          btn.textContent = oldText;
        }, 1200);
      } catch (err) {
        console.warn("Copy failed:", err);
        alert("Could not copy code.");
      }
    });
  });

  // Stop button on the typing indicator
  messagesEl.querySelectorAll(".stop-pill").forEach(btn => {
    btn.addEventListener("click", stopGenerating);
  });
  
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

async function sendMessage() {
  const text = inputEl.value.trim();

  // Allow send if there's text OR at least one fully-uploaded attachment
  const readyAttachments = pendingAttachments.filter(a => !a.uploading && a.r2Key);
  if (!text && readyAttachments.length === 0) return;

  // Block send if uploads are still in progress
  if (pendingAttachments.some(a => a.uploading)) {
    alert("Please wait for attachments to finish uploading.");
    return;
  }

  // Block attachments on Gemini (worker rejects them anyway)
  if (readyAttachments.length > 0 && currentProvider === "gemini") {
    alert("Gemini doesn't support file/image attachments. Please switch to OpenAI or Anthropic, or remove the attachment.");
    return;
  }

  if (currentIndex === null) createNewChat();
  const chat = chats[currentIndex];

  const userMessage = {
    role: "user",
    content: text,
    time: formatDateTime(),
    model: modelSelector.options[modelSelector.selectedIndex].text
  };

  // Attach uploaded files (if any)
  if (readyAttachments.length > 0) {
    userMessage.attachments = readyAttachments.map(a => ({
      r2Key: a.r2Key,
      filename: a.filename,
      contentType: a.contentType
    }));
  }

  chat.messages.push(userMessage);

 if (chat.title === "New Chat" || !chat.title) {
  if (text) {
    const firstLine = text.split(/\r?\n/)[0];
    chat.title = firstLine.length > 40 ? firstLine.slice(0, 40) + "…" : firstLine;
  } else if (readyAttachments.length > 0) {
    chat.title = `📎 ${readyAttachments[0].filename}`;  // fallback title
  }
}
  chat.messages.push({ role: "assistant", content: "__TYPING__", time: formatDateTime() });
  renderMessages();
  
  inputEl.value = "";
  
  // Clear attachments now that they're attached to the message
  pendingAttachments.forEach(a => { if (a.previewUrl) URL.revokeObjectURL(a.previewUrl); });
  pendingAttachments = [];
  renderChips();
  
  autoResize();
  
  requestAnimationFrame(() => {
    updateScrollBtnPosition();
  });
  
  saveChats();
  saveChatsToWorker();
  
  // Create the abort controller before the fetch so the user can stop a hanging model
  activeAbortController = new AbortController();

  try {
    const cleanMessages = chat.messages
      .filter(m => m.content !== "__TYPING__")
      .slice(-10)
      .reduce((acc, msg) => {
        // Avoid two consecutive messages from the same role
        if (acc.length > 0 && acc[acc.length - 1].role === msg.role) {
          acc[acc.length - 1] = msg; // replace with latest
        } else {
          acc.push(msg);
        }
        return acc;
      }, []);

    // Final safety check - Anthropic requires last message to be user
    if (cleanMessages.length > 0 && cleanMessages[cleanMessages.length - 1].role !== "user") {
      cleanMessages.pop();
    }

    console.log("About to send:", {
      provider: currentProvider,
      model: modelSelector.options[modelSelector.selectedIndex].text,
      messages: cleanMessages
    });

    const res = await fetch(`${WORKER_URL}/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${authToken}`
      },
      body: JSON.stringify({
        provider: currentProvider,
        model: currentModel,
        ...extraFields(),
        messages: cleanMessages,
      }),
      signal: activeAbortController.signal,
    });

    if (await isLoginExpired(res)) { await handleUnauthorized(); return; }

    console.log("HTTP status:", res.status);

    const rawText = await res.text();
    console.log("Worker raw response:", rawText);

    let data = {};
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch (jsonErr) {
      throw new Error(`Invalid JSON from worker: ${rawText}`);
    }

    if (res.status === 401 && LOGIN_EXPIRED_RE.test(data.error || "")) { await handleUnauthorized(); return; }
    if (!res.ok) {
      throw new Error(data.detail || data.error || `Worker returned ${res.status}`);
    }

    const answer = extractAnswer(data);

      chat.messages[chat.messages.length - 1] = {
      role: "assistant",
      content: answer,
      time: formatDateTime(),
      model: modelSelector.options[modelSelector.selectedIndex].text
    };
  } catch (e) {
    // User pressed the Stop button — abort is expected, not an error
    if (e.name === "AbortError") {
      return;
    }
    console.error("sendMessage failed:", e);

    chat.messages[chat.messages.length - 1] = {
      role: "assistant",
      content: "Error: " + e.message,
      time: formatDateTime(),
      model: modelSelector.options[modelSelector.selectedIndex].text
    };
  } finally {
    activeAbortController = null;
  }

  saveChats();
  saveChatsToWorker();
  renderMessages();
  renderChatList();
}

async function sendMessageRetry() {
  if (currentIndex === null) createNewChat();
  const chat = chats[currentIndex];

  // Check if any recent message has attachments + Gemini is selected
  const hasAttachments = chat.messages
    .slice(-10)
    .some(m => Array.isArray(m.attachments) && m.attachments.length > 0);

  if (hasAttachments && currentProvider === "gemini") {
    alert("This conversation contains attachments, which Gemini doesn't support. Please switch to OpenAI or Anthropic to retry.");
    return;
  }

  chat.messages.push({ role: "assistant", content: "__TYPING__", time: formatDateTime() });
  renderMessages();
  saveChats();
  saveChatsToWorker();

  // Create the abort controller so the user can stop a hanging retry
  activeAbortController = new AbortController();

  try {
     const cleanMessages = chat.messages
      .filter(m => m.content !== "__TYPING__")
      .slice(-10)
      .reduce((acc, msg) => {
        // Avoid two consecutive messages from the same role
        if (acc.length > 0 && acc[acc.length - 1].role === msg.role) {
          acc[acc.length - 1] = msg; // replace with latest
        } else {
          acc.push(msg);
        }
        return acc;
      }, []);
    
    // Final safety check - Anthropic requires last message to be user
    if (cleanMessages.length > 0 && cleanMessages[cleanMessages.length - 1].role !== "user") {
      cleanMessages.pop();
    }

    console.log("Retry send:", {
      provider: currentProvider,
      model: currentModel,
      messages: cleanMessages
    });

       const res = await fetch(`${WORKER_URL}/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${authToken}`
      }, 
      body: JSON.stringify({
        provider: currentProvider,
        model: currentModel,
        ...extraFields(),
        messages: cleanMessages.map(m => ({
          role: m.role,
          content: m.content,
          ...(m.attachments ? { attachments: m.attachments } : {})
        })),
      }),
      signal: activeAbortController.signal,
  });

    if (await isLoginExpired(res)) { await handleUnauthorized(); return; }

    console.log("Retry status:", res.status);

    const rawText = await res.text();
    console.log("Retry raw response:", rawText);

    let data = {};
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch {
      throw new Error(`Invalid JSON from worker: ${rawText}`);
    }

    if (!res.ok) {
      throw new Error(data.detail || data.error || `Worker returned ${res.status}`);
    }

    const answer = extractAnswer(data);

        chat.messages[chat.messages.length - 1] = {
      role: "assistant",
      content: answer,
      time: formatDateTime(),
      model: modelSelector.options[modelSelector.selectedIndex].text
    };
  } catch (e) {
    // User pressed the Stop button — abort is expected, not an error
    if (e.name === "AbortError") {
      return;
    }
    console.error("sendMessageRetry failed:", e);

    chat.messages[chat.messages.length - 1] = {
      role: "assistant",
      content: "Error: " + e.message,
      time: formatDateTime(),
      model: modelSelector.options[modelSelector.selectedIndex].text
    };
  } finally {
    activeAbortController = null;
  }

  saveChats();
  saveChatsToWorker();
  renderMessages();
  renderChatList();
}
  document.getElementById("newChatBtn").addEventListener("click", () => {
    createNewChat();
    if (window.innerWidth <= 768) closeSidebar();
  });
  document.getElementById("sendBtn").addEventListener("click", sendMessage);
  inputEl.addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });
  
// ==========================
// MODEL SELECTOR - DESKTOP DROPDOWN
// ==========================
// Rebuilds the dropdown and the mobile sheet from modelCatalog.
function renderModelUI() {
  let value = `${currentProvider}|${currentModel}`;
  if (!modelCatalog.some(m => `${m.provider}|${m.id}` === value)) {
    // The saved model was removed from the list; fall back to the first one.
    // First model in the order the picker shows them.
    const first = MODEL_PROVIDERS.map(p => modelCatalog.find(m => m.provider === p.key)).find(Boolean);
    currentProvider = first.provider;
    currentModel = first.id;
    value = `${currentProvider}|${currentModel}`;
    localStorage.setItem("chat_provider", currentProvider);
    localStorage.setItem("chat_model", currentModel);
  }

  modelSelector.replaceChildren();
  modelSheetList.replaceChildren();

  MODEL_PROVIDERS.forEach(provider => {
    const items = modelCatalog.filter(m => m.provider === provider.key);
    if (!items.length) return;

    const separator = document.createElement("option");
    separator.disabled = true;
    separator.textContent = `── ${provider.label} ──`;
    modelSelector.appendChild(separator);

    const label = document.createElement("p");
    label.className = "model-group-label";
    label.textContent = provider.label;
    modelSheetList.appendChild(label);

    items.forEach(model => {
      const optionValue = `${model.provider}|${model.id}`;

      const option = document.createElement("option");
      option.value = optionValue;
      option.textContent = model.name;
      modelSelector.appendChild(option);

      const button = document.createElement("button");
      button.className = "model-sheet-option";
      button.dataset.model = optionValue;

      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("width", "24");
      svg.setAttribute("height", "24");
      svg.setAttribute("aria-hidden", "true");
      const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
      use.setAttribute("href", `#${provider.icon}`);
      svg.appendChild(use);

      const info = document.createElement("span");
      info.className = "model-info";
      const nameEl = document.createElement("span");
      nameEl.className = "model-name";
      nameEl.textContent = model.name;
      info.appendChild(nameEl);

      const check = document.createElement("span");
      check.className = "model-check";
      check.textContent = "✓";

      button.append(svg, info, check);
      modelSheetList.appendChild(button);
    });
  });

  modelSelector.value = value;
  syncActiveModel(value);
}

renderModelUI();

modelSelector.addEventListener("change", (e) => {
  const value = e.target.value || "";
  const parts = value.split("|");

  if (parts.length === 2) {
    currentProvider = parts[0];
    currentModel = parts[1];
  } else {
    currentProvider = "openai";
    currentModel = value || "gpt-5.5-2026-04-23";
  }

  localStorage.setItem("chat_provider", currentProvider);
  localStorage.setItem("chat_model", currentModel);

  console.log("Model selection changed:", {
    currentProvider,
    currentModel
  });
  syncActiveModel(e.target.value);
});

// ==========================
// THEME - PALETTE SHEET (BOTTOM SHEET)
// ==========================
function openPaletteSheet() {
  paletteSheet.classList.remove("hidden");
  sheetBackdrop.classList.remove("hidden");

  requestAnimationFrame(() => {
    paletteSheet.classList.add("show");
    sheetBackdrop.classList.add("show");
  });

  paletteBtn.setAttribute("aria-expanded", "true");
  document.body.style.overflow = "hidden";
}

function closePaletteSheet() {
  paletteSheet.classList.remove("show");
  sheetBackdrop.classList.remove("show");
  paletteBtn.setAttribute("aria-expanded", "false");
  document.body.style.overflow = "";

  setTimeout(() => {
    paletteSheet.classList.add("hidden");
    sheetBackdrop.classList.add("hidden");
  }, 220);
}

// Palette swatches in the web settings dialog
document.querySelectorAll(".palette-option").forEach(btn => {
  btn.addEventListener("click", () => {
    currentPalette = btn.dataset.palette; // Blue/Purple/Green/etc
    applyTheme();
  });
});

// ==========================
// MODEL SELECTOR - MOBILE BOTTOM SHEET
// ==========================
function openModelSheet() {
    modelSheet.classList.remove('hidden');
    modelSheetBackdrop.classList.remove('hidden');
    requestAnimationFrame(() => {
    modelSheet.classList.add('show');
    modelSheetBackdrop.classList.add('show');
    });
    document.body.style.overflow = 'hidden';
    }
    
    function closeModelSheet() {
    modelSheet.classList.remove('show');
    modelSheetBackdrop.classList.remove('show');
    document.body.style.overflow = '';
    setTimeout(() => {
    modelSheet.classList.add('hidden');
    modelSheetBackdrop.classList.add('hidden');
    }, 220);
    }
    
    function syncActiveModel(currentVal) {
    modelSheetList.querySelectorAll('.model-sheet-option').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.model === currentVal);
    });
    }
    
   modelSelector.addEventListener('mousedown', (e) => {
  if (window.innerWidth <= 768) {
    e.preventDefault();
    openModelSheet();
  }
});
    closeModelSheetBtn?.addEventListener('click', closeModelSheet);
    modelSheetBackdrop?.addEventListener('click', closeModelSheet);
    
    // Delegated, because the options are rebuilt whenever the model list changes.
    modelSheetList.addEventListener('click', (e) => {
    const btn = e.target.closest('.model-sheet-option');
    if (!btn) return;
    const value = btn.dataset.model;
    const parts = value.split('|');
    if (parts.length === 2) {
    currentProvider = parts[0];
    currentModel = parts[1];
    } else {
    currentProvider = 'openai';
    currentModel = value;
    }
    localStorage.setItem('chat_provider', currentProvider);
    localStorage.setItem('chat_model', currentModel);
    modelSelector.value = value;
    syncActiveModel(value);
    console.log('Mobile model selected:', { currentProvider, currentModel });
    setTimeout(closeModelSheet, 180);
    });

// ==========================
// SETTINGS
// ==========================
// In the Android app the settings button opens the native screen. In a browser
// it opens this dialog, which edits the same things (theme, text size, models).
const settingsBtn        = document.getElementById("settingsBtn");
const settingsModal      = document.getElementById("settingsModal");
const settingsFontSlider = document.getElementById("settingsFontSlider");
const settingsFontValue  = document.getElementById("settingsFontValue");
const modelEditModal     = document.getElementById("modelEditModal");

// Which catalog index the edit dialog is changing; -1 means adding.
let editingModelIndex = -1;

function formatTimestamp(ms) {
  return new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

function syncSettingsControls() {
  document.querySelectorAll("#settingsModeChips .settings-chip").forEach(chip => {
    chip.classList.toggle("active", chip.dataset.mode === currentMode);
  });
  settingsFontSlider.value = fontScale;
  settingsFontValue.textContent = `${Math.round(fontScale * 100)}%`;

  const styleKey = localStorage.getItem("response_style") || "default";
  document.querySelectorAll("#settingsStyleChips .settings-chip").forEach(chip => {
    chip.classList.toggle("active", chip.dataset.style === styleKey);
  });
  const customBox = document.getElementById("settingsCustomStyle");
  customBox.hidden = styleKey !== "custom";
  customBox.value = localStorage.getItem("custom_style") || "";
  document.getElementById("settingsStyleHint").textContent =
    styleKey === "custom" ? "" : (STYLE_PRESETS[styleKey] || "No extra instruction.");
  const reasoningKey = localStorage.getItem("reasoning") || "default";
  document.querySelectorAll("#settingsReasoningChips .settings-chip").forEach(chip => {
    chip.classList.toggle("active", chip.dataset.reasoning === reasoningKey);
  });
}

// Provider key whose models are being reordered (null = none).
let reorderingProvider = null;

function renderSettingsModels() {
  document.getElementById("settingsModelsUpdated").textContent = modelsUpdatedAt
    ? `Last updated ${formatTimestamp(modelsUpdatedAt)}`
    : "Using the built-in list";

  const list = document.getElementById("settingsModelList");
  list.replaceChildren();

  MODEL_PROVIDERS.forEach(provider => {
    const rows = modelCatalog
      .map((model, index) => ({ model, index }))
      .filter(r => r.model.provider === provider.key);
    if (!rows.length) return;
    const reordering = reorderingProvider === provider.key;

    const heading = document.createElement("div");
    heading.className = "settings-model-group";
    const title = document.createElement("span");
    title.textContent = provider.label;
    // Pencil starts reordering this provider; the check saves the order.
    const toggle = document.createElement("button");
    toggle.className = "settings-icon-btn";
    toggle.textContent = reordering ? "✓" : "✎";
    toggle.classList.toggle("save-order", reordering);
    toggle.setAttribute("aria-label", reordering ? `Save ${provider.label} order` : `Reorder ${provider.label} models`);
    toggle.disabled = !reordering && reorderingProvider !== null;
    toggle.addEventListener("click", () => {
      if (reordering) saveProviderOrder(provider.key, groupEl);
      else { reorderingProvider = provider.key; renderSettingsModels(); }
    });
    heading.append(title, toggle);
    list.appendChild(heading);

    const groupEl = document.createElement("div");
    groupEl.className = "settings-model-rows";
    list.appendChild(groupEl);

    rows.forEach(({ model, index }) => {
      const row = document.createElement("div");
      row.className = "settings-model-row";
      row.dataset.index = String(index);

      const info = document.createElement("div");
      info.className = "settings-model-info";
      const name = document.createElement("div");
      name.textContent = model.name;
      const id = document.createElement("div");
      id.className = "settings-model-id";
      id.textContent = model.id;
      info.append(name, id);

      if (reordering) {
        const handle = document.createElement("button");
        handle.className = "settings-drag-handle";
        handle.textContent = "☰";
        handle.setAttribute("aria-label", `Drag ${model.name}`);
        handle.addEventListener("pointerdown", e => startRowDrag(e, row, groupEl));
        row.append(handle, info);
      } else {
        const edit = document.createElement("button");
        edit.className = "settings-icon-btn";
        edit.setAttribute("aria-label", `Edit ${model.name}`);
        edit.textContent = "✎";
        edit.addEventListener("click", () => openModelEditor(index));

        const del = document.createElement("button");
        del.className = "settings-icon-btn model-delete-btn";
        del.setAttribute("aria-label", `Delete ${model.name}`);
        // SVG rather than the emoji: emoji ignore CSS colour, so the icon can't be themed.
        del.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>';
        del.addEventListener("click", () => {
          if (modelCatalog.length === 1) return;
          modelCatalog = modelCatalog.filter((_, i) => i !== index);
          commitModelCatalog();
        });
        row.append(info, edit, del);
      }
      groupEl.appendChild(row);
    });
  });

  document.getElementById("settingsAddModelBtn").disabled = reorderingProvider !== null;
}

// Drag a row by its handle (mouse or touch). Neighbours are moved around the
// dragged row rather than moving the row itself, so the pointer capture on
// its handle is never lost.
function startRowDrag(e, row, groupEl) {
  e.preventDefault();
  const handle = e.currentTarget;
  try { handle.setPointerCapture(e.pointerId); } catch (err) { /* synthetic events */ }
  row.classList.add("dragging");

  const mid = el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };

  const onMove = ev => {
    const y = ev.clientY;
    let prev = row.previousElementSibling;
    while (prev && y < mid(prev)) { row.after(prev); prev = row.previousElementSibling; }
    let next = row.nextElementSibling;
    while (next && y > mid(next)) { row.before(next); next = row.nextElementSibling; }
  };
  const onEnd = () => {
    row.classList.remove("dragging");
    handle.removeEventListener("pointermove", onMove);
    handle.removeEventListener("pointerup", onEnd);
    handle.removeEventListener("pointercancel", onEnd);
  };
  handle.addEventListener("pointermove", onMove);
  handle.addEventListener("pointerup", onEnd);
  handle.addEventListener("pointercancel", onEnd);
}

// Writes the on-screen order of one provider back into the catalog. The
// provider's models fill the same slots, so other providers keep their place.
function saveProviderOrder(providerKey, groupEl) {
  const order = [...groupEl.querySelectorAll(".settings-model-row")].map(r => Number(r.dataset.index));
  const slots = order.slice().sort((a, b) => a - b);
  reorderingProvider = null;
  if (order.every((value, i) => value === slots[i])) { renderSettingsModels(); return; }
  const next = modelCatalog.slice();
  order.forEach((fromIndex, i) => { next[slots[i]] = modelCatalog[fromIndex]; });
  modelCatalog = next;
  commitModelCatalog();
}

// Stamps the edit time, saves, and refreshes every place the list is shown.
function commitModelCatalog() {
  modelsUpdatedAt = Date.now();
  localStorage.setItem("model_catalog", JSON.stringify(modelCatalog));
  localStorage.setItem("model_catalog_updated", String(modelsUpdatedAt));
  renderModelUI();
  renderSettingsModels();
}

function openModelEditor(index) {
  editingModelIndex = index;
  const model = index >= 0 ? modelCatalog[index] : null;
  const providerSelect = document.getElementById("modelEditProvider");
  providerSelect.replaceChildren();
  MODEL_PROVIDERS.forEach(p => {
    const option = document.createElement("option");
    option.value = p.key;
    option.textContent = p.label;
    providerSelect.appendChild(option);
  });
  providerSelect.value = model ? model.provider : MODEL_PROVIDERS[0].key;
  document.getElementById("modelEditId").value = model ? model.id : "";
  document.getElementById("modelEditName").value = model ? model.name : "";
  document.getElementById("modelEditError").textContent = "";
  document.getElementById("modelEditTitle").textContent = model ? "Edit model" : "Add model";
  modelEditModal.classList.add("active");
}

function saveModelEditor() {
  const provider = document.getElementById("modelEditProvider").value;
  const id = document.getElementById("modelEditId").value.trim();
  const name = document.getElementById("modelEditName").value.trim();
  const errorEl = document.getElementById("modelEditError");

  if (!id) { errorEl.textContent = "Model ID is required."; return; }
  if (!name) { errorEl.textContent = "Display name is required."; return; }
  if (id.includes("|")) { errorEl.textContent = "Model ID cannot contain '|'."; return; }
  const clash = modelCatalog.some((m, i) =>
    i !== editingModelIndex && m.provider === provider && m.id === id);
  if (clash) { errorEl.textContent = "That model is already in the list."; return; }

  const entry = { provider, id, name };
  if (editingModelIndex >= 0) {
    modelCatalog = modelCatalog.map((m, i) => (i === editingModelIndex ? entry : m));
  } else {
    modelCatalog = [...modelCatalog, entry];
  }
  modelEditModal.classList.remove("active");
  commitModelCatalog();
}

function openSettings() {
  if (Native) { Native.openSettings(); return; }
  reorderingProvider = null;
  syncSettingsControls();
  renderSettingsModels();
  applyTheme(); // refreshes the active swatch
  settingsModal.classList.add("active");
}

function closeSettings() {
  settingsModal.classList.remove("active");
  reorderingProvider = null; // an unsaved reorder is discarded
}

settingsBtn.addEventListener("click", openSettings);
document.getElementById("settingsCloseBtn").addEventListener("click", closeSettings);

document.querySelectorAll("#settingsModeChips .settings-chip").forEach(chip => {
  chip.addEventListener("click", () => {
    currentMode = chip.dataset.mode;
    applyTheme();
    syncSettingsControls();
  });
});

document.querySelectorAll("#settingsStyleChips .settings-chip").forEach(chip => {
  chip.addEventListener("click", () => {
    localStorage.setItem("response_style", chip.dataset.style);
    syncSettingsControls();
  });
});
document.getElementById("settingsCustomStyle").addEventListener("input", (e) => {
  localStorage.setItem("custom_style", e.target.value.slice(0, 500));
});
document.querySelectorAll("#settingsReasoningChips .settings-chip").forEach(chip => {
  chip.addEventListener("click", () => {
    localStorage.setItem("reasoning", chip.dataset.reasoning);
    syncSettingsControls();
  });
});

settingsFontSlider.addEventListener("input", () => {
  fontScale = Number(settingsFontSlider.value) || 1;
  applyTheme();
  syncSettingsControls();
});

document.getElementById("settingsAddModelBtn").addEventListener("click", () => openModelEditor(-1));
document.getElementById("settingsResetModelsBtn").addEventListener("click", () => {
  if (!confirm("Replace your model list with the built-in models?")) return;
  modelCatalog = DEFAULT_MODELS.map(m => ({ ...m }));
  commitModelCatalog();
});
document.getElementById("modelEditSave").addEventListener("click", saveModelEditor);
document.getElementById("modelEditCancel").addEventListener("click", () => {
  modelEditModal.classList.remove("active");
});

// ==========================
// KEYBOARD SHORTCUTS
// ==========================
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (modelEditModal.classList.contains("active")) modelEditModal.classList.remove("active");
    else if (settingsModal.classList.contains("active")) closeSettings();
    else if (modelSheet && !modelSheet.classList.contains("hidden")) closeModelSheet();
  }
});

  (async () => {
    applyTheme();
    syncActiveModel(`${currentProvider}|${currentModel}`);

    // The native Settings screen asked to log out; do it before anything loads.
    if (nativeSettings && nativeSettings.logout) {
      Native.ackLogout();
      await performLogout();
      return;
    }
    
   // NEW — show login modal if not authenticated
    const authed = await initAuth();
    if (!authed) return;

    // Show cached chats straight away so the list is never blank while the
    // network wakes up; the Worker copy replaces them once it answers.
    const cachedRaw = localStorage.getItem("secure_chat_chats");
    if (cachedRaw) {
      try {
        const cached = JSON.parse(cachedRaw);
        if (Array.isArray(cached) && cached.length) {
          chats = cached;
          const cachedIndex = Number(localStorage.getItem("secure_chat_index"));
          currentIndex = (!isNaN(cachedIndex) && cachedIndex >= 0 && cachedIndex < chats.length) ? cachedIndex : 0;
          renderChatList();
          renderMessages();
        }
      } catch (e) { /* bad cache; the Worker copy will replace it */ }
    }

    await new Promise(r => setTimeout(r, 150)); // ← small breathing room

    // Puts the active chat first, as the app has always done on load.
    function applyWorkerChats(workerChats) {
      chats = workerChats;
      const savedIndex = Number(localStorage.getItem("secure_chat_index"));
      if (!isNaN(savedIndex) && savedIndex >= 0 && savedIndex < chats.length) {
        const [activeChat] = chats.splice(savedIndex, 1);
        chats.unshift(activeChat);
      }
      currentIndex = 0;
      localStorage.setItem("secure_chat_chats", JSON.stringify(chats));
      localStorage.setItem("secure_chat_index", String(currentIndex));
      renderChatList();
      renderMessages();
    }

    // One load attempt, retried with backoff on network errors and 5xx.
    // Returns { chats } on success, { unauthorized: true } on 401, else null.
    async function fetchWorkerChats(attempts) {
      for (let i = 0; i < attempts; i++) {
        try {
          const res = await fetch(`${WORKER_URL}/load?userId=${encodeURIComponent(userId)}`, {
            headers: { "Authorization": `Bearer ${authToken}` }
          });
          if (res.status === 401) { await handleUnauthorized(); return { unauthorized: true }; }
          if (res.ok) return { chats: await res.json() };
          if (res.status < 500) return null; // a 4xx will not fix itself
        } catch (e) {
          console.warn("Could not load from worker (attempt " + (i + 1) + "):", e);
        }
        if (i < attempts - 1) await new Promise(r => setTimeout(r, 1000 * 2 ** i));
      }
      return null;
    }

    // Worker unreachable at startup: keep trying in the background and swap the
    // chats in when it answers. Never while a reply is being generated.
    let reconnecting = false;
    function reconnectLater() {
      if (reconnecting) return;
      reconnecting = true;
      const attempt = async () => {
        if (!reconnecting || activeAbortController) return;
        const result = await fetchWorkerChats(1);
        if (!result || result.unauthorized) return;
        reconnecting = false;
        window.removeEventListener("online", attempt);
        document.removeEventListener("visibilitychange", onVisible);
        clearInterval(timer);
        if (Array.isArray(result.chats) && result.chats.length) applyWorkerChats(result.chats);
      };
      const onVisible = () => { if (document.visibilityState === "visible") attempt(); };
      const timer = setInterval(attempt, 15000);
      window.addEventListener("online", attempt);
      document.addEventListener("visibilitychange", onVisible);
    }

    const result = await fetchWorkerChats(5);
    if (result && result.unauthorized) return;

    if (result && Array.isArray(result.chats) && result.chats.length) {
      applyWorkerChats(result.chats);
      return;
    }

    if (result) {
      // Worker reachable but holds no chats: original behaviour.
      await loadChats();
    } else {
      // Worker unreachable: use what is cached on this device without pushing
      // it (or a fresh empty chat) over the saved copy, and retry in the background.
      if (!chats.length) {
        chats = [{ id: Date.now().toString(), title: "New Chat", messages: [], pinned: false }];
        currentIndex = 0;
      }
      reconnectLater();
    }

    renderChatList();
    renderMessages();
  })();
});
