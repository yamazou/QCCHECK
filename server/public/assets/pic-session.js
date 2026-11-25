(function () {
  const STORAGE_KEY = "qc_pic_session";

  function readSession() {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const s = JSON.parse(raw);
      if (!s || s.picMasterId == null) return null;
      if (s.loginId === undefined) s.loginId = "";
      return s;
    } catch (_e) {
      return null;
    }
  }

  function writeSession(session) {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  }

  function clearSession() {
    sessionStorage.removeItem(STORAGE_KEY);
  }

  function hasMasterAccess() {
    return !!readSession()?.masterFlag;
  }

  function formatSessionLabel(session) {
    if (!session) return "";
    const loginLabel = String(session.loginId || "").trim() || "(blank)";
    const name = String(session.picName || "").trim();
    if (name) return `${loginLabel} — ${name}`;
    return loginLabel;
  }

  async function loginWithLoginId(loginId) {
    const res = await fetch("/api/pic-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ loginId: String(loginId ?? "") })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || `Login failed (${res.status})`);
    }
    const session = {
      picMasterId: data.picMasterId,
      loginId: data.loginId == null ? "" : String(data.loginId),
      picNo: data.picNo,
      picName: data.picName,
      masterFlag: !!data.masterFlag,
      checkSheetFlag: !!data.checkSheetFlag,
      loggedInAt: Date.now()
    };
    writeSession(session);
    return session;
  }

  function showLoginModal() {
    return new Promise((resolve) => {
      let overlay = document.getElementById("picLoginOverlay");
      if (!overlay) {
        overlay = document.createElement("div");
        overlay.id = "picLoginOverlay";
        overlay.className = "pic-login-overlay";
        overlay.innerHTML = `
          <div class="pic-login-card" role="dialog" aria-modal="true" aria-labelledby="picLoginTitle">
            <h2 id="picLoginTitle">Sign in</h2>
            <p>Enter your Login ID or scan QR code. Leave blank and Continue for default login.</p>
            <label for="picLoginInput">Login ID</label>
            <div class="pic-login-input-row">
              <input id="picLoginInput" type="password" autocomplete="off" maxlength="100" />
              <button type="button" id="picLoginToggleVis" class="pic-login-toggle-vis" aria-label="Show Login ID" title="Show Login ID">
                <svg class="pic-login-icon-show" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
                  <path fill="currentColor" d="M12 5C7 5 2.73 8.11 1 12c1.73 3.89 6 7 11 7s9.27-3.11 11-7c-1.73-3.89-6-7-11-7zm0 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8zm0-6.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z"/>
                </svg>
                <svg class="pic-login-icon-hide" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" hidden>
                  <path fill="currentColor" d="M12 6.5a5.5 5.5 0 0 1 5.45 4.67l1.5 1.5c1.38-1.23 2.4-2.82 3.05-4.67-1.73-3.89-6-7-11-7-1.2 0-2.34.2-3.4.55l1.56 1.56A5.47 5.47 0 0 1 12 6.5zM2 4.27l1.75 1.75C2.73 8.11 1 11 1 12c1.73 3.89 6 7 11 7 1.55 0 3.03-.3 4.38-.84l2.13 2.13 1.27-1.27L3.27 3 2 4.27zM7.53 9.8l1.55 1.55a2.5 2.5 0 0 0 3.38 3.38l1.56 1.56a5.5 5.5 0 0 1-6.49-6.49z"/>
                </svg>
              </button>
            </div>
            <button type="button" id="picLoginBtn">Continue</button>
            <div id="picLoginErr" class="pic-login-err" style="display:none;"></div>
          </div>
        `;
        document.body.appendChild(overlay);
      } else {
        overlay.style.display = "flex";
      }

      const input = overlay.querySelector("#picLoginInput");
      const btn = overlay.querySelector("#picLoginBtn");
      const toggleVis = overlay.querySelector("#picLoginToggleVis");
      const errEl = overlay.querySelector("#picLoginErr");
      let busy = false;

      function setLoginIdVisible(visible) {
        if (!input || !toggleVis) return;
        input.type = visible ? "text" : "password";
        const showIcon = toggleVis.querySelector(".pic-login-icon-show");
        const hideIcon = toggleVis.querySelector(".pic-login-icon-hide");
        if (showIcon) showIcon.hidden = visible;
        if (hideIcon) hideIcon.hidden = !visible;
        const label = visible ? "Hide Login ID" : "Show Login ID";
        toggleVis.setAttribute("aria-label", label);
        toggleVis.title = label;
        toggleVis.setAttribute("aria-pressed", visible ? "true" : "false");
      }

      if (toggleVis && !toggleVis.dataset.bound) {
        toggleVis.dataset.bound = "1";
        toggleVis.onclick = () => {
          setLoginIdVisible(input.type === "password");
          input.focus();
        };
      }
      setLoginIdVisible(false);

      const showErr = (msg) => {
        errEl.style.display = msg ? "block" : "none";
        errEl.textContent = msg || "";
      };

      const submit = async () => {
        if (busy) return;
        const loginId = String(input.value ?? "");
        busy = true;
        btn.disabled = true;
        showErr("");
        try {
          const session = await loginWithLoginId(loginId);
          overlay.style.display = "none";
          resolve(session);
        } catch (e) {
          showErr(e.message || String(e));
          input.focus();
          input.select();
        } finally {
          busy = false;
          btn.disabled = false;
        }
      };

      btn.onclick = submit;
      input.onkeydown = (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          submit();
        }
      };

      setTimeout(() => {
        input.value = "";
        setLoginIdVisible(false);
        input.focus();
      }, 0);
    });
  }

  async function ensureSession() {
    const existing = readSession();
    if (existing) {
      try {
        return await loginWithLoginId(existing.loginId ?? "");
      } catch (_e) {
        clearSession();
      }
    }
    return showLoginModal();
  }

  function finishLogin() {
    document.body.classList.remove("pic-login-pending");
    window.dispatchEvent(new Event("pic-session-ready"));
    if (window.AppNav && typeof window.AppNav.remount === "function") {
      window.AppNav.remount();
    }
  }

  async function init() {
    const body = document.body;
    const loginRequired = body.dataset.picLoginRequired === "true";
    const requireMaster = body.dataset.picRequireMaster === "true";
    if (!loginRequired && !requireMaster) return;

    if (loginRequired) {
      body.classList.add("pic-login-pending");
      await ensureSession();
    }

    if (requireMaster && !hasMasterAccess()) {
      window.location.replace("/?master_denied=1");
      return;
    }

    finishLogin();
  }

  window.PicSession = {
    readSession,
    clearSession,
    hasMasterAccess,
    loginWithLoginId,
    ensureSession,
    formatSessionLabel
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => { init().catch(() => {}); });
  } else {
    init().catch(() => {});
  }
})();
