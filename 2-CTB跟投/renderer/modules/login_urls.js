(function () {
  "use strict";
  const STORAGE_KEY = "ctb988.login-url-choices.v1";
  function validUrl(value) {
    if (typeof value !== "string") return "";
    const text = value.trim();
    try {
      const url = new URL(text);
      return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password
        ? (url.pathname === "/" && !url.search && !url.hash ? url.origin : url.href) : "";
    } catch (_) { return ""; }
  }
  function createUrlChoices(storage, defaults) {
    const clean = values => [...new Set((Array.isArray(values) ? values : []).map(validUrl).filter(Boolean))];
    let saved = {};
    try { saved = JSON.parse(storage.getItem(STORAGE_KEY)) || {}; } catch (_) {}
    let removed = clean(saved.removed), urls = clean([...defaults, ...clean(saved.urls)]);
    function persist(nextUrls, nextRemoved) {
      try { storage.setItem(STORAGE_KEY, JSON.stringify({ urls: nextUrls, removed: nextRemoved })); }
      catch (_) { return false; }
      urls = nextUrls; removed = nextRemoved;
      return true;
    }
    return {
      list(extra = []) { return clean([...urls, ...extra]).filter(url => !removed.includes(url)); },
      remember(value) {
        const url = validUrl(value);
        if (!url || removed.includes(url) || urls.includes(url)) return false;
        return persist([...urls, url], removed);
      },
      remove(value) {
        const url = validUrl(value);
        return !!url && persist(urls.filter(item => item !== url), clean([...removed, url]));
      },
    };
  }
  if (typeof module !== "undefined" && module.exports) module.exports = { createUrlChoices, STORAGE_KEY };
  if (typeof document === "undefined") return;

  const sourceSelect = document.getElementById("subaccount-url-select");
  const sourceInput = document.getElementById("subaccount-url-input");
  const followInput = document.getElementById("follow-url-input");
  if (!sourceSelect || !sourceInput || !followInput) return;
  let storage;
  try { storage = window.localStorage; } catch (_) { storage = null; }
  const choices = createUrlChoices(storage, Array.from(sourceSelect.options, option => option.value));
  const popup = document.createElement("div"), menu = document.createElement("div");
  popup.id = "login-url-options"; popup.className = "login-url-options";
  popup.setAttribute("role", "listbox"); popup.setAttribute("aria-label", "登录网址候选列表");
  menu.id = "login-url-context-menu"; menu.className = "login-url-context-menu";
  menu.setAttribute("role", "menu");
  popup.hidden = menu.hidden = true;
  document.body.append(popup, menu);
  let owner = null, deleteUrl = "", returnFocus = null;
  const notify = text => { if (typeof demoMessage === "function") demoMessage(text); };
  function close() {
    popup.hidden = menu.hidden = true;
    document.querySelectorAll('[aria-controls="login-url-options"]').forEach(el => el.setAttribute("aria-expanded", "false"));
  }
  function position(element, x, y) {
    element.style.left = "4px"; element.style.top = "4px";
    const bounds = element.getBoundingClientRect();
    element.style.left = `${Math.max(4, Math.min(x, window.innerWidth - bounds.width - 4))}px`;
    element.style.top = `${Math.max(4, Math.min(y, window.innerHeight - bounds.height - 4))}px`;
  }
  function allChoices() {
    return choices.list(Array.from(sourceSelect.options, option => option.value));
  }
  function context(value, event) {
    if (!allChoices().includes(validUrl(value))) return;
    event.preventDefault(); event.stopPropagation();
    deleteUrl = value;
    menu.replaceChildren();
    const button = document.createElement("button");
    button.type = "button"; button.textContent = "删除这个网址";
    button.title = value; button.setAttribute("role", "menuitem");
    menu.append(button); menu.hidden = false;
    position(menu, event.clientX, event.clientY);
    button.focus();
  }
  function choose(value) {
    const target = owner;
    close();
    if (!target) return;
    if (target === sourceSelect) {
      if (!Array.from(sourceSelect.options).some(option => option.value === value)) {
        const option = document.createElement("option");
        option.value = value; option.textContent = value;
        sourceSelect.insertBefore(option, sourceSelect.querySelector('[value="__custom__"]'));
      }
      sourceSelect.value = value;
      sourceSelect.dispatchEvent(new Event("change", { bubbles: true }));
      (value === "__custom__" ? sourceInput : sourceSelect).focus();
    } else {
      target.value = value;
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      target.focus();
    }
  }
  function placePopup() {
    if (!owner || popup.hidden) return;
    const bounds = owner.getBoundingClientRect();
    if (!bounds.width || !bounds.height || bounds.bottom < 0 || bounds.top > window.innerHeight) { close(); return; }
    popup.style.minWidth = `${Math.min(Math.max(bounds.width, 220), window.innerWidth - 8)}px`;
    const below = bounds.bottom + 3;
    position(popup, bounds.left, below + popup.offsetHeight > window.innerHeight - 4 ? bounds.top - popup.offsetHeight - 3 : below);
  }
  function open(target) {
    close(); owner = target; returnFocus = target;
    popup.replaceChildren();
    for (const url of allChoices()) {
      const button = document.createElement("button");
      button.type = "button"; button.textContent = url; button.dataset.url = url;
      button.setAttribute("role", "option"); button.setAttribute("aria-selected", String(validUrl(target.value) === url));
      button.title = `${url}（右键可删除）`;
      popup.append(button);
    }
    if (target === sourceSelect) {
      const custom = document.createElement("button");
      custom.type = "button"; custom.dataset.custom = "true";
      custom.textContent = "＋ 输入其他自定义网址…";
      popup.append(custom);
    } else if (!popup.children.length) {
      const empty = document.createElement("div");
      empty.className = "login-url-empty"; empty.textContent = "暂无候选网址，可直接输入";
      popup.append(empty);
    }
    popup.hidden = false;
    placePopup();
    target.setAttribute("aria-expanded", "true");
  }
  popup.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (button) choose(button.dataset.custom ? "__custom__" : button.dataset.url);
  });
  popup.addEventListener("contextmenu", event => {
    const button = event.target.closest("[data-url]");
    if (button) context(button.dataset.url, event);
  });
  menu.addEventListener("click", event => {
    if (!event.target.closest("button")) return;
    const wasOpen = !popup.hidden;
    menu.hidden = true;
    if (!choices.remove(deleteUrl)) { notify("无法保存网址删除结果，请检查本地存储后重试。"); return; }
    notify("已从候选列表删除网址，已保存方案保持原样。");
    if (wasOpen && owner) open(owner);
    else close();
  });
  function bindKeys(element) {
    element.setAttribute("aria-controls", popup.id);
    element.setAttribute("aria-expanded", "false");
    element.addEventListener("keydown", event => {
      if (event.key === "ArrowDown" || element === sourceSelect && ["ArrowUp", "Enter", " ", "Home", "End"].includes(event.key)) {
        event.preventDefault(); open(element); popup.querySelector("button")?.focus();
      } else if (element === sourceSelect && event.key.length === 1 && !event.ctrlKey && !event.metaKey) {
        event.preventDefault(); open(element);
      }
    });
    element.addEventListener("contextmenu", event => context(element.value, event));
  }
  bindKeys(sourceSelect);
  sourceSelect.addEventListener("mousedown", event => { if (event.button === 0) event.preventDefault(); });
  sourceSelect.addEventListener("click", () => { if (!popup.hidden && owner === sourceSelect) close(); else open(sourceSelect); });
  for (const input of [sourceInput, followInput]) {
    input.removeAttribute("list"); input.setAttribute("autocomplete", "off");
    const wrap = document.createElement("span"); wrap.className = "login-url-input-wrap";
    input.before(wrap); wrap.append(input);
    const arrow = document.createElement("button");
    arrow.type = "button"; arrow.className = "login-url-arrow"; arrow.textContent = "▾";
    arrow.id = `${input.id}-choices`; arrow.title = "选择网址（列表内右键删除）";
    arrow.setAttribute("aria-label", "展开登录网址列表");
    arrow.setAttribute("aria-controls", popup.id); arrow.setAttribute("aria-expanded", "false");
    wrap.append(arrow);
    arrow.addEventListener("click", () => { if (!popup.hidden && owner === input) close(); else { open(input); arrow.setAttribute("aria-expanded", "true"); } });
    input.addEventListener("change", () => choices.remember(input.value));
    bindKeys(input);
  }
  document.addEventListener("click", event => {
    if (!popup.contains(event.target) && !menu.contains(event.target) && event.target !== owner && !event.target.closest(".login-url-arrow")) close();
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && (!popup.hidden || !menu.hidden)) { event.preventDefault(); event.stopPropagation(); close(); returnFocus?.focus(); }
    else if (event.key === "Tab") close();
    else if (popup.contains(event.target) && ["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      const buttons = Array.from(popup.querySelectorAll("button")), index = buttons.indexOf(document.activeElement);
      buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    }
  }, true);
  window.addEventListener("resize", close);
  document.addEventListener("scroll", event => { if (!popup.contains(event.target)) { menu.hidden = true; placePopup(); } }, true);
})();
