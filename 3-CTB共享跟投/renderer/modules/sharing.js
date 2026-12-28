"use strict";
(() => {
  const api = window.ctb988;
  if (!api?.sharingStatus) return;
  const shared = api.clientRole === "shared";
  let inlineInitialized = false;
  let connBadge = null;
  let acctBadge = null;
  let changePwdBtn = null;
  let alertBanner = null;
  let alertHideTimer = null;
  let currentCustomerId = "";

  function showSharingAlert(kind, text) {
    if (!alertBanner) {
      alertBanner = document.createElement("div");
      alertBanner.id = "sharing-alert-banner";
      alertBanner.style.cssText = "position:fixed;top:40px;left:50%;transform:translateX(-50%);z-index:99999;display:flex;align-items:center;gap:10px;padding:8px 14px;border-radius:8px;font-size:13px;font-weight:700;color:#ffffff;box-shadow:0 6px 20px rgba(0,0,0,0.28);max-width:92vw;";
      const msgSpan = document.createElement("span");
      msgSpan.className = "sharing-alert-text";
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.textContent = "关闭";
      closeBtn.style.cssText = "background:rgba(255,255,255,0.22);border:1px solid rgba(255,255,255,0.45);color:#fff;border-radius:5px;padding:2px 8px;font-size:12px;cursor:pointer;";
      closeBtn.onclick = () => { if (alertBanner) alertBanner.style.display = "none"; };
      alertBanner.append(msgSpan, closeBtn);
      document.body.append(alertBanner);
    }
    if (alertHideTimer) { clearTimeout(alertHideTimer); alertHideTimer = null; }
    const msgSpan = alertBanner.querySelector(".sharing-alert-text");
    if (msgSpan) msgSpan.textContent = text;
    if (kind === "login_required") {
      alertBanner.style.background = "#dc2626";
    } else if (kind === "disconnected") {
      alertBanner.style.background = "#ea580c";
    } else {
      alertBanner.style.background = "#16a34a";
      alertHideTimer = setTimeout(() => {
        if (alertBanner) alertBanner.style.display = "none";
      }, 6000);
    }
    alertBanner.style.display = "flex";
    if (typeof window.demoMessage === "function") {
      try {
        window.demoMessage(text, kind === "reconnected" ? "status-green" : "status-red");
      } catch (_) {}
    }
  }

  function openChangePasswordDialog() {
    if (!api.sharingChangePassword) return;
    const dlg = document.createElement("dialog");
    dlg.style.cssText = "position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);margin:0;width:300px;max-width:92vw;padding:18px 20px 16px;border:1px solid #cbd5e1;border-radius:10px;background:#ffffff;color:#111827;box-shadow:0 12px 32px rgba(15,23,42,0.25);font-family:inherit;";
    const title = document.createElement("div");
    title.textContent = currentCustomerId ? `修改登录密码（${currentCustomerId}）` : "修改登录密码";
    title.style.cssText = "font-size:15px;font-weight:700;color:#111827;margin-bottom:10px;";
    const l1 = document.createElement("div");
    l1.textContent = "新密码（至少 8 位）：";
    l1.style.cssText = "font-size:12px;font-weight:600;color:#374151;margin-bottom:4px;";
    const i1 = document.createElement("input");
    i1.type = "password";
    i1.placeholder = "请输入新密码";
    i1.style.cssText = "width:100%;height:34px;padding:0 10px;border:1px solid #d1d5db;border-radius:6px;font-size:13px;box-sizing:border-box;margin-bottom:10px;outline:none;";
    const l2 = document.createElement("div");
    l2.textContent = "确认新密码：";
    l2.style.cssText = "font-size:12px;font-weight:600;color:#374151;margin-bottom:4px;";
    const i2 = document.createElement("input");
    i2.type = "password";
    i2.placeholder = "请再次输入新密码";
    i2.style.cssText = "width:100%;height:34px;padding:0 10px;border:1px solid #d1d5db;border-radius:6px;font-size:13px;box-sizing:border-box;outline:none;";
    const msg = document.createElement("div");
    msg.style.cssText = "min-height:18px;font-size:12px;color:#dc2626;margin:8px 0 10px;";
    const row = document.createElement("div");
    row.style.cssText = "display:flex;justify-content:flex-end;gap:8px;";
    const btnCancel = document.createElement("button");
    btnCancel.type = "button";
    btnCancel.textContent = "取消";
    btnCancel.className = "apple-btn";
    btnCancel.style.cssText = "height:30px;padding:0 12px;font-size:12px;";
    const btnOk = document.createElement("button");
    btnOk.type = "button";
    btnOk.textContent = "确认修改";
    btnOk.className = "apple-btn apple-btn-primary";
    btnOk.style.cssText = "height:30px;padding:0 14px;font-size:12px;";
    row.append(btnCancel, btnOk);
    dlg.append(title, l1, i1, l2, i2, msg, row);
    document.body.append(dlg);
    const closeDlg = () => {
      try { dlg.close(); } catch (_) {}
      dlg.remove();
    };
    btnCancel.onclick = closeDlg;
    btnOk.onclick = async () => {
      const p1 = i1.value;
      const p2 = i2.value;
      if (!p1 || p1.length < 8) {
        msg.style.color = "#dc2626";
        msg.textContent = "新密码至少需要 8 位字符";
        i1.focus();
        return;
      }
      if (p1 !== p2) {
        msg.style.color = "#dc2626";
        msg.textContent = "两次输入的新密码不一致";
        i2.focus();
        return;
      }
      btnOk.disabled = true;
      msg.style.color = "#0a66ff";
      msg.textContent = "正在修改…";
      try {
        const res = await api.sharingChangePassword({ newPassword: p1 });
        if (res?.ok) {
          closeDlg();
          window.alert("✔ 登录密码已修改成功，下次登录请使用新密码。");
        } else {
          msg.style.color = "#dc2626";
          msg.textContent = res?.reason || "修改失败，请稍后重试";
          btnOk.disabled = false;
        }
      } catch (_) {
        msg.style.color = "#dc2626";
        msg.textContent = "网络异常，请稍后重试";
        btnOk.disabled = false;
      }
    };
    i2.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); btnOk.click(); } });
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); closeDlg(); });
    dlg.showModal();
    i1.focus();
  }

  acctBadge = document.createElement("span");
  acctBadge.id = "sharing-titlebar-account";
  acctBadge.className = "pill-badge";
  acctBadge.style.cssText = "margin-left:6px; font-size:11px; padding:2px 8px; background:#eff6ff; color:#1d4ed8; border:1px solid #bfdbfe; -webkit-app-region:no-drag; display:none;";

  changePwdBtn = document.createElement("button");
  changePwdBtn.type = "button";
  changePwdBtn.id = "sharing-titlebar-change-pwd";
  changePwdBtn.textContent = "修改密码";
  changePwdBtn.style.cssText = "margin-left:6px; font-size:11px; padding:2px 8px; border-radius:999px; border:1px solid #cbd5e1; background:#ffffff; color:#374151; cursor:pointer; -webkit-app-region:no-drag; display:none;";
  changePwdBtn.addEventListener("click", openChangePasswordDialog);

  connBadge = document.createElement("span");
  connBadge.id = "sharing-titlebar-status";
  connBadge.className = "pill-badge pill-red";
  connBadge.style.cssText = "margin-left:10px; font-size:11px; padding:2px 8px; -webkit-app-region:no-drag;";
  connBadge.textContent = "● 服务器未连接";

  if (shared) {
    document.body.classList.add("sharing-client"); document.title = "CTB共享跟投";
    const brand = document.querySelector(".titlebar-app-title"); if (brand) brand.textContent = "CTB共享跟投";
    document.querySelector(".titlebar-left")?.append(connBadge, acctBadge, changePwdBtn);
    document.querySelectorAll(".subaccount-inputs-grid input,.subaccount-inputs-grid select,#load-members,#btn-add-subaccount,#btn-cancel-subaccount,#chk-auto-prewarm")
      .forEach(control => { control.disabled = true; if (control.tagName === "INPUT") control.value = ""; });
    const prewarm = document.getElementById("auto-prewarm-wrap"); if (prewarm) prewarm.hidden = true;

    const leftCard = document.querySelector(".settings-left-card");
    const planModalCard = document.querySelector("#plan-modal .modal-card");
    if (leftCard && planModalCard) {
      const host = document.createElement("div");
      host.className = "inline-plan-settings-host";
      host.append(planModalCard);
      leftCard.prepend(host);

      const closeBtn = document.getElementById("modal-close-btn");
      if (closeBtn) closeBtn.hidden = true;
      const cancelBtn = document.getElementById("btn-cancel-plan");
      if (cancelBtn) cancelBtn.textContent = "清空重填";
      const planTitle = document.getElementById("modal-plan-title");
      if (planTitle) planTitle.textContent = "方案设置";
    }
  } else {
    document.querySelector(".titlebar-left")?.append(connBadge, acctBadge, changePwdBtn);
  }

  function update(next) {
    window._sharingMembers = Array.isArray(next.members) ? next.members : [];
    if (next.alert === "login_required") {
      showSharingAlert("login_required", "【紧急提醒】9050 服务器登录已失效或无权限，共享跟投已暂停，请重新登录！");
    } else if (next.alert === "disconnected") {
      showSharingAlert("disconnected", "【提醒】9050 服务器连接意外断开，正在自动重连中，请注意跟投状态！");
    } else if (next.alert === "reconnected") {
      showSharingAlert("reconnected", "【恢复】9050 服务器已重新连接，共享跟投继续。");
    } else if (next.connected && alertBanner && alertBanner.style.display !== "none" && alertBanner.style.background === "rgb(220, 38, 38)") {
      alertBanner.style.display = "none";
    }
    if (next.connected && typeof window._tryReconnectOfflineSharedPlans === "function") {
      window._tryReconnectOfflineSharedPlans(next);
    }
    const cust = String(next.customer || "").trim();
    currentCustomerId = cust;
    if (connBadge) {
      if (next.connected) {
        connBadge.className = "pill-badge pill-green";
        connBadge.textContent = "● 服务器已连接";
      } else {
        connBadge.className = "pill-badge pill-red";
        connBadge.textContent = "● 服务器未连接";
      }
    }
    if (acctBadge) {
      if (next.connected && cust) {
        acctBadge.textContent = `帐号: ${cust}`;
        acctBadge.style.display = "";
      } else {
        acctBadge.style.display = "none";
      }
    }
    if (changePwdBtn) {
      changePwdBtn.style.display = (next.connected && cust) ? "" : "none";
    }
    if (shared && window._followPlanEngine?.openPlanModal) {
      const firstMember = window._sharingMembers[0] || { code: "", name: "", id: "", provider: "" };
      if (!inlineInitialized) {
        inlineInitialized = true;
        window._followPlanEngine.openPlanModal(firstMember.code, firstMember.name, firstMember.id ? `shared:${firstMember.id}` : "", null, false, firstMember.id ? firstMember : null);
      } else if (typeof window._refreshSharedMemberDropdown === "function") {
        window._refreshSharedMemberDropdown();
      }
    }
  }
  let receivedState = false;
  api.onSharingState(next => { receivedState = true; update(next); });
  Promise.resolve().then(() => api.sharingStatus()).then(next => { if (!receivedState) update(next); })
    .catch(() => {});
})();
