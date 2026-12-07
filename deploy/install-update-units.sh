#!/usr/bin/env bash
# =============================================================================
# Cardien · 一键更新单元安装脚本（只需执行一次，需 root）
#
#   sudo bash /var/www/cardien/deploy/install-update-units.sh
#
# 做四件事：
#   1. 创建状态目录 /var/lib/cardien/update（cardien 可写，root 可写）
#   2. 安装 cardien-update.service / cardien-update.path
#   3. 给 cardien-api.service 补 StateDirectory=cardien（否则 API 写不了状态目录）
#   4. daemon-reload + 启用 path 单元 + 重启 API
#
# 执行后，管理后台「系统更新」卡片里的「立即更新」按钮即可用。
# =============================================================================

set -Eeuo pipefail

APP_DIR="${APP_DIR:-/var/www/cardien}"
STATE_DIR="${UPDATE_STATE_DIR:-/var/lib/cardien/update}"
RUN_AS="${RUN_AS:-cardien}"
SYSTEMD_DIR=/etc/systemd/system

log() { printf '[install-update] %s\n' "$*"; }
fail() { printf '[install-update][FATAL] %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = "0" ] || fail "请用 root 执行：sudo bash $0"
[ -d "$APP_DIR" ] || fail "应用目录不存在：$APP_DIR"
command -v systemctl >/dev/null || fail "未检测到 systemd，无法安装触发单元"
id "$RUN_AS" >/dev/null 2>&1 || fail "运行账号不存在：$RUN_AS"

# ---- 1. 状态目录 ------------------------------------------------------------
log "创建状态目录 $STATE_DIR"
install -d -o "$RUN_AS" -g "$RUN_AS" -m 0755 "$STATE_DIR"

# ---- 2. 安装单元 ------------------------------------------------------------
for unit in cardien-update.service cardien-update.path; do
  src="$APP_DIR/deploy/$unit"
  [ -f "$src" ] || fail "缺少单元文件：$src"
  install -m 0644 "$src" "$SYSTEMD_DIR/$unit"
  log "已安装 $SYSTEMD_DIR/$unit"
done

# ---- 3. API 单元补 StateDirectory（ProtectSystem=strict 下唯一放行 /var/lib/cardien）----
API_UNIT="$SYSTEMD_DIR/cardien-api.service"
if [ -f "$API_UNIT" ]; then
  if grep -q '^StateDirectory=' "$API_UNIT"; then
    log "cardien-api.service 已含 StateDirectory，跳过"
  else
    cp -a "$API_UNIT" "$API_UNIT.bak.$(date +%Y%m%d%H%M%S)"
    # 插到 [Service] 段之后的第一行配置位置
    sed -i '/^\[Service\]/a StateDirectory=cardien' "$API_UNIT"
    log "已为 cardien-api.service 追加 StateDirectory=cardien（原文件已备份）"
  fi
else
  log "未找到 $API_UNIT，请确认 API 单元已部署；本次仅安装更新触发单元"
fi

# ---- 4. 生效 ----------------------------------------------------------------
log "systemctl daemon-reload"
systemctl daemon-reload

log "启用 cardien-update.path"
systemctl enable --now cardien-update.path

if systemctl list-unit-files | grep -q '^cardien-api.service'; then
  log "重启 cardien-api 以应用 StateDirectory"
  systemctl restart cardien-api
fi

log "完成。当前状态："
systemctl --no-pager --lines=0 status cardien-update.path || true
log "现在可在管理后台「系统更新」卡片点击「立即更新」"
