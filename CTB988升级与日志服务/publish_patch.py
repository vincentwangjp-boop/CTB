#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
一键打包并推送 CTB988 补丁到升级服务器。
示例:
  python publish_patch.py --channel ctb988-std --source "C:\\Users\\Administrator\\Desktop\\CTB跟投" --version 2026.11.30.1 --files ctb988_login/fast_protocol.py renderer/renderer.js --force --notes "修复会员登录速度"
"""
import argparse
import base64
import io
import json
import urllib.request
import zipfile
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent

_CLIENT_HISTORICAL_CLEANUP = [
    "ctb988_login/__main__.py",
    "ctb988_login/bet_executor.py",
    "ctb988_login/member_pnl_read.py",
    "ctb988_login/waiting_browser.py",
    "electron/ctb_sg_odds.js",
    "electron/hkjc_odds.js",
    "electron/sharing-admin.js",
    "electron/sharing_admin_preload.js",
    "electron/sharing_records_preload.js",
    "renderer/modules/shared_records.js",
    "renderer/modules/sharing_admin.js",
    "renderer/modules/sharing_authorization.js",
    "renderer/modules/sharing_demo.js",
    "renderer/modules/sharing_demo_model.js",
    "renderer/sharing-admin.css",
    "renderer/sharing-admin.html",
    "renderer/sharing-demo.css",
    "renderer/sharing-demo.html",
    "renderer/sharing-records.html",
    "renderer/web-bridge.js",
    "sharing/config.js",
    "sharing/run.js",
    "sharing/server.js",
    "sharing/store.js",
    "sharing/web_admin.js",
]

_ADMIN_HISTORICAL_CLEANUP = [
    "ctb988_login/__init__.py",
    "ctb988_login/__main__.py",
    "ctb988_login/account_limits_read.py",
    "ctb988_login/announcement_ocr.py",
    "ctb988_login/bet_executor.py",
    "ctb988_login/business_read.py",
    "ctb988_login/captcha.py",
    "ctb988_login/captcha_service.py",
    "ctb988_login/chrome_workflow.py",
    "ctb988_login/config.py",
    "ctb988_login/developer_logging.py",
    "ctb988_login/direct_history.py",
    "ctb988_login/fast_protocol.py",
    "ctb988_login/full_flow.py",
    "ctb988_login/gui_backend.py",
    "ctb988_login/hidden_browser.py",
    "ctb988_login/history_validation.py",
    "ctb988_login/login_evidence.py",
    "ctb988_login/login_service.py",
    "ctb988_login/login_transport.py",
    "ctb988_login/member_browser_login.py",
    "ctb988_login/member_pnl_read.py",
    "ctb988_login/ocr_reader.py",
    "ctb988_login/open_shared_chrome.py",
    "ctb988_login/own_account_read.py",
    "ctb988_login/own_read_session.py",
    "ctb988_login/own_transaction_feed.py",
    "ctb988_login/pin_ocr.py",
    "ctb988_login/player_markdown.py",
    "ctb988_login/player_visible_ocr.py",
    "ctb988_login/popup_ocr.py",
    "ctb988_login/race_identity.py",
    "ctb988_login/result.py",
    "ctb988_login/session_transport.py",
    "ctb988_login/shared_record_navigation.py",
    "ctb988_login/shared_source.py",
    "ctb988_login/terms_ocr.py",
    "ctb988_login/trans_history.py",
    "ctb988_login/vendor/mask.js",
    "ctb988_login/waiting_browser.py",
    "ctb988_login/workflow.py",
    "electron/auto_prewarm.js",
    "electron/background_browser_host.js",
    "electron/business_receipt.js",
    "electron/captcha_service.js",
    "electron/ctb_sg_odds.js",
    "electron/debug_db.js",
    "electron/directBetClient.js",
    "electron/direct_receipt.js",
    "electron/follow_display_read.js",
    "electron/follow_execution.js",
    "electron/follow_log.js",
    "electron/follow_pnl.js",
    "electron/follow_rule_guard.js",
    "electron/foreground_window.js",
    "electron/hkjc_odds.js",
    "electron/keep_alive.js",
    "electron/login_service.js",
    "electron/main.js",
    "electron/own_account_reader.js",
    "electron/own_account_reader_pool.js",
    "electron/plan_identity.js",
    "electron/preload.js",
    "electron/security.js",
    "electron/session_identity.js",
    "electron/shared_login.js",
    "electron/sharing_records_preload.js",
    "electron/sharing_runtime.js",
    "follow_bet/amount.js",
    "follow_bet/index.js",
    "follow_bet/model.js",
    "follow_bet/shared_account_queue.js",
    "follow_bet/state_machine.js",
    "follow_bet/submission_journal.js",
    "follow_bet/submitted_ledger.js",
    "follow_bet/unsettled_confirmation.js",
    "renderer/index.html",
    "renderer/modules/login_urls.js",
    "renderer/modules/own_account_display.js",
    "renderer/modules/shared_records.js",
    "renderer/modules/sharing.js",
    "renderer/modules/sharing_demo.js",
    "renderer/modules/sharing_demo_model.js",
    "renderer/renderer.js",
    "renderer/sharing-demo.css",
    "renderer/sharing-demo.html",
    "renderer/sharing-login.html",
    "renderer/sharing-records.html",
    "renderer/sharing.css",
    "renderer/styles.css",
    "renderer/web-bridge.js",
    "sharing/client.js",
    "sharing/provider.js",
    "sharing/receiver.js",
    "sharing/web_admin.js",
]

DEFAULT_CHANNEL_CLEANUP = {
    "ctb988-shared-admin": _ADMIN_HISTORICAL_CLEANUP,
    "ctb988-shared-2": _CLIENT_HISTORICAL_CLEANUP,
    "ctb988-shared-3": _CLIENT_HISTORICAL_CLEANUP,
}


def main():
    ap = argparse.ArgumentParser(description="CTB988 补丁一键打包与推送工具")
    ap.add_argument("--server", default="http://127.0.0.1:8788", help="升级服务器地址")
    ap.add_argument("--token", default="", help="管理员 API Token（留空自动读取同目录 config.json）")
    ap.add_argument("--channel", required=True, help="目标通道: ctb988-std / ctb988-copy / ctb988-shared-admin / ctb988-shared-2 / ctb988-shared-3")
    ap.add_argument("--source", required=True, help="源软件根目录")
    ap.add_argument("--version", required=True, help="新版本号，例如 2026.11.30.1")
    ap.add_argument("--files", nargs="*", default=None, help="相对路径列表（留空则自动打包全部最新代码文件，跳过运行环境与客户数据）")
    ap.add_argument("--delete", nargs="*", default=[], help="升级后需自动清理的废件相对路径列表")
    ap.add_argument("--notes", default="", help="更新说明")
    ap.add_argument("--force", action="store_true", help="是否强制客户端升级")
    ap.add_argument("--machines", default="", help="仅推送给指定机器 ID（逗号分隔；留空=全量推送）")
    args = ap.parse_args()

    token = args.token
    if not token:
        cfg_path = BASE_DIR / "config.json"
        if cfg_path.exists():
            token = json.loads(cfg_path.read_text(encoding="utf-8")).get("admin_api_token", "")
    if not token:
        raise SystemExit("未提供 --token 且当前目录未找到 config.json")

    src_root = Path(args.source).resolve()
    file_list = args.files
    if not file_list:
        skip_dirs = {"data", "logs", "node_modules", "python-portable", "__pycache__", ".git"}
        skip_files = {"update_config.json"}
        skip_exts = {".exe", ".db", ".pyc", ".log"}
        file_list = []
        for p in sorted(src_root.rglob("*")):
            if not p.is_file():
                continue
            rel = p.relative_to(src_root)
            if any(part in skip_dirs for part in rel.parts):
                continue
            if rel.name.lower() in skip_files or p.suffix.lower() in skip_exts:
                continue
            file_list.append(rel.as_posix())
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        packed_set = set()
        for rel in file_list:
            rel_norm = rel.replace("\\", "/").lstrip("/")
            fp = (src_root / rel_norm).resolve()
            if not fp.is_file():
                raise SystemExit(f"文件不存在: {fp}")
            zf.write(fp, arcname=rel_norm)
            packed_set.add(rel_norm)
            print(f"  + 打包: {rel_norm} ({fp.stat().st_size} bytes)")
        # 自动合并该通道的历史累计清理清单，确保任何老版本客户端升级都能一次清光全部历史废弃文件
        merged_cleanup = []
        seen_cleanup = set()
        for item in list(DEFAULT_CHANNEL_CLEANUP.get(args.channel, [])) + list(args.delete or []):
            norm = item.replace("\\", "/").lstrip("/")
            if norm and norm not in seen_cleanup and norm not in packed_set:
                seen_cleanup.add(norm)
                merged_cleanup.append(norm)
        if merged_cleanup:
            cleanup_bytes = json.dumps({"delete": merged_cleanup}, ensure_ascii=False).encode("utf-8")
            zf.writestr("_cleanup.json", cleanup_bytes)
            print(f"  + 清理清单: _cleanup.json ({len(merged_cleanup)} 项)")
        # 仅在全量代码打包模式（未传 --files）时写入 _manifest.json，客户端升级后自动清理 5 个代码目录内不在名单中的任何旧代码文件
        if not args.files:
            manifest_obj = {
                "managedDirs": ["ctb988_login", "electron", "follow_bet", "renderer", "sharing"],
                "managedExts": [".js", ".py", ".html", ".css"],
                "files": sorted(packed_set),
            }
            zf.writestr("_manifest.json", json.dumps(manifest_obj, ensure_ascii=False).encode("utf-8"))
            print(f"  + 代码总名单: _manifest.json ({len(packed_set)} 个正式文件)")

    payload = json.dumps({
        "channel": args.channel,
        "version": args.version,
        "notes": args.notes,
        "force": bool(args.force),
        "targetMachines": args.machines,
        "zipBase64": base64.b64encode(buf.getvalue()).decode("ascii"),
    }).encode("utf-8")

    req = urllib.request.Request(
        f"{args.server.rstrip('/')}/api/admin/releases/publish",
        data=payload,
        headers={
            "Content-Type": "application/json",
            "X-Admin-Token": token,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        res = json.loads(resp.read().decode("utf-8"))
    print("推送结果:", json.dumps(res, ensure_ascii=False))


if __name__ == "__main__":
    main()
