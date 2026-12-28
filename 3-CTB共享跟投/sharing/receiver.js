"use strict";
// This adapter only publishes source evidence. It never grants a follow run.
class SharedReceiver {
  constructor({ client, guard, loadPlan, emit, hold, pause }) {
    Object.assign(this, { client, guard, loadPlan, emit, hold, pause }); this.scans = new Map();
    client.on("snapshot", id => { for (const [name, scan] of this.scans) if (scan.id === id) this.publish(name); });
    client.on("unavailable", id => { for (const [name, scan] of this.scans) if (scan.id === id) this.unavailable(name); });
    client.on("revoked", id => { for (const [name, scan] of [...this.scans]) if (scan.id === id) {
      this.stop(name); this.pause(name, "sharing_revoked"); this.emit({ planName: name, mode: "fetch_history", type: "sharing_revoked" });
    } });
  }
  start(name) {
    const cfg = this.loadPlan(name), member = cfg && this.client.members.get(cfg.sharedMemberId);
    if (!this.client.connected) return { ok: false, error: "sharing_disconnected" };
    if (!member || member.code !== cfg.memberCode) return { ok: false, error: "shared_member_invalid" };
    this.stop(name);
    const generation = this.guard.begin(name, { username: cfg.subAccount, url: cfg.subUrl, targetMember: cfg.memberCode });
    this.scans.set(name, { id: member.id, epoch: member.epoch, generation });
    const snapshot = this.publish(name);
    return { ok: true, snapshot, waiting: !snapshot };
  }
  allowed(name) {
    try {
      const scan = this.scans.get(name), cfg = this.loadPlan(name);
      return Boolean(scan && cfg?.sharedMemberId === scan.id && this.client.members.get(scan.id)?.epoch === scan.epoch && this.client.current(scan.id));
    } catch (_) { return false; }
  }
  publish(name) {
    const scan = this.scans.get(name);
    if (!scan) return null;
    if (!this.allowed(name)) { this.unavailable(name); return null; }
    const snapshot = this.guard.publish(name, scan.generation, this.client.current(scan.id));
    if (snapshot) this.emit({ planName: name, mode: "fetch_history", type: "history_loaded", snapshot });
    else this.unavailable(name);
    return snapshot;
  }
  unavailable(name) {
    const scan = this.scans.get(name); if (!scan) return;
    this.guard.invalidate(name, scan.generation);
    this.emit({ planName: name, mode: "fetch_history", type: "history_read_failed", reason: "共享数据暂不可用，等待最新完整记录" });
  }
  stop(name) { const scan = this.scans.get(name); if (!scan) return; this.guard.invalidate(name, scan.generation); this.scans.delete(name); this.hold(name); }
  disconnect() { for (const name of [...this.scans.keys()]) { this.stop(name); this.pause(name, "sharing_disconnected"); } }
}
module.exports = { SharedReceiver };
