(function () {
  const MASTER_ITEMS = [
    { key: "parts", label: "Parts Master", href: "/admin.html", id: "adminMasterDataLink" },
    { key: "machine", label: "Machine Master", href: "/other-master.html", id: "otherMasterDataLink" },
    { key: "pic", label: "PIC Master", href: "/pic-master.html", id: null }
  ];

  function isMasterCurrent(current, key) {
    return current === key;
  }

  function isAnyMasterCurrent(current) {
    return MASTER_ITEMS.some((item) => item.key === current);
  }

  function canShowMasterMenu() {
    if (window.PicSession && typeof window.PicSession.hasMasterAccess === "function") {
      return window.PicSession.hasMasterAccess();
    }
    return true;
  }

  function buildMasterMenu(current) {
    if (!canShowMasterMenu()) return "";
    const items = MASTER_ITEMS.map((item) => {
      const cls = isMasterCurrent(current, item.key) ? "nav-master-item is-current" : "nav-master-item";
      const idAttr = item.id ? ` id="${item.id}"` : "";
      return `<a href="${item.href}" class="${cls}" role="menuitem"${idAttr}>${item.label}</a>`;
    }).join("");
    const triggerInner = isAnyMasterCurrent(current)
      ? "<strong>Master</strong>"
      : "Master";
    return `<span class="nav-master">
      <button type="button" class="nav-master-trigger" aria-haspopup="true" aria-expanded="false">${triggerInner}<span class="nav-master-caret" aria-hidden="true">▾</span></button>
      <span class="nav-master-menu" role="menu">
        <span class="nav-master-label">Master</span>
        ${items}
      </span>
    </span>`;
  }

  function buildNav(current) {
    const checkSheet = current === "checksheet"
      ? "<strong>CHECK SHEET PROD</strong>"
      : '<a id="checkSheetLink" href="/">CHECK SHEET PROD</a>';
    const history = current === "history"
      ? "<strong>Monthly History</strong>"
      : '<a href="/daily-check-history.html">Monthly History</a>';
    const masterPart = buildMasterMenu(current);
    const masterSep = masterPart ? '<span class="nav-sep" aria-hidden="true">·</span>' : "";
    return `${checkSheet}<span class="nav-sep" aria-hidden="true">·</span>${history}${masterSep}${masterPart}`;
  }

  function initMasterDropdown(navRoot) {
    const master = navRoot.querySelector(".nav-master");
    if (!master) return;
    const trigger = master.querySelector(".nav-master-trigger");
    const close = () => {
      master.classList.remove("is-open");
      if (trigger) trigger.setAttribute("aria-expanded", "false");
    };
    if (trigger) {
      trigger.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const open = master.classList.toggle("is-open");
        trigger.setAttribute("aria-expanded", open ? "true" : "false");
      });
    }
    document.addEventListener("click", (e) => {
      if (!master.contains(e.target)) close();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") close();
    });
  }

  function mount() {
    document.querySelectorAll("[data-app-nav]").forEach((el) => {
      const current = String(el.dataset.navCurrent || "").trim();
      el.innerHTML = buildNav(current);
      el.classList.add("app-top-nav");
      initMasterDropdown(el);
    });
    if (window.PicSession && typeof window.PicSession.readSession === "function") {
      const s = window.PicSession.readSession();
      if (s) {
        document.querySelectorAll("[data-app-nav]").forEach((nav) => {
          if (nav.querySelector(".pic-session-badge")) return;
          const badge = document.createElement("span");
          badge.className = "pic-session-badge";
          const label = window.PicSession && typeof window.PicSession.formatSessionLabel === "function"
            ? window.PicSession.formatSessionLabel(s)
            : (s.picName ? `${s.picNo} (${s.picName})` : s.picNo);
          badge.innerHTML = `<span aria-hidden="true">·</span> ${label} <button type="button" class="pic-session-change">Change</button>`;
          badge.querySelector(".pic-session-change").onclick = async (e) => {
            e.preventDefault();
            window.PicSession.clearSession();
            document.body.classList.add("pic-login-pending");
            await window.PicSession.ensureSession();
            document.body.classList.remove("pic-login-pending");
            window.dispatchEvent(new Event("pic-session-ready"));
            mount();
          };
          nav.appendChild(badge);
        });
      }
    }
  }

  function tryMount() {
    if (document.body.classList.contains("pic-login-pending")) return;
    mount();
  }

  window.AppNav = {
    remount: mount,
    updateMasterHrefs(partsHref, machineHref) {
      const parts = document.getElementById("adminMasterDataLink");
      const machine = document.getElementById("otherMasterDataLink");
      if (parts && partsHref) parts.href = partsHref;
      if (machine && machineHref) machine.href = machineHref;
    },
    updateCheckSheetHref(href) {
      const a = document.getElementById("checkSheetLink");
      if (a && href) a.href = href;
    }
  };

  if (document.body.classList.contains("pic-login-pending")) {
    window.addEventListener("pic-session-ready", tryMount, { once: false });
  } else if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", tryMount);
  } else {
    tryMount();
  }
  window.addEventListener("pic-session-ready", tryMount);
})();
