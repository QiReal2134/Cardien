#!/usr/bin/env bash
# =============================================================================
# Cardien · 一键更新单元安装脚本（需 root 执行）
#
#   sudo bash /var/www/cardien/deploy/install-update-units.sh
#
# 做五件事：
#   1. 创建状态目录 /var/lib/cardien/update（cardien 可写）
#   2. 将 update-runner.sh 以 root:root 0750 安装到 /usr/local/libexec/cardien-update-runner.sh
#   3. 按当前环境变量模板化安装 cardien-update.service / cardien-update.path
#   4. 给 cardien-api.service 补 StateDirectory=cardien（备份存至 /var/backups/cardien）
#   5. daemon-reload + 启用 path 单元 + 重启 API
#
# 注意：若仓库更新了 deploy/update-runner.sh，需由运维人工审阅后重新执行本脚本同步。
# =============================================================================

set -Eeuo pipefail

APP_DIR="${APP_DIR:-/var/www/cardien}"
STATE_DIR="${UPDATE_STATE_DIR:-/var/lib/cardien/update}"
RUN_AS="${RUN_AS:-cardien}"
SERVICE="${SERVICE:-cardien-api}"
RUNNER_DEST="${RUNNER_DEST:-/usr/local/libexec/cardien-update-runner.sh}"
SYSTEMD_DIR=/etc/systemd/system
BACKUP_DIR=/var/backups/cardien

log() { printf '[install-update] %s\n' "$*"; }
fail() { printf '[install-update][FATAL] %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = "0" ] || fail "请用 root 执行：sudo bash $0"
[ -d "$APP_DIR" ] || fail "应用目录不存在：$APP_DIR"
command -v systemctl >/dev/null || fail "未检测到 systemd，无法安装触发单元"
id "$RUN_AS" >/dev/null 2>&1 || fail "运行账号不存在：$RUN_AS"

# 拒绝含换行符的环境变量，防止破坏 systemd unit 文件结构
for v in "$APP_DIR" "$STATE_DIR" "$RUN_AS" "$SERVICE" "$RUNNER_DEST"; do
  case "$v" in
    *$'\n'*|*$'\r'*) fail "配置路径/名称不能包含换行符" ;;
  esac
done

escape_sed_repl() {
  printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'
}

# ---- 1. 状态目录 ------------------------------------------------------------
log "创建状态目录 $STATE_DIR"
install -d -o "$RUN_AS" -g "$RUN_AS" -m 0755 "$STATE_DIR"

# ---- 2. 安装 root 独占的更新执行器 ------------------------------------------
RUNNER_SRC="$APP_DIR/deploy/update-runner.sh"
[ -f "$RUNNER_SRC" ] && [ ! -L "$RUNNER_SRC" ] || fail "缺少或非法的执行器脚本：$RUNNER_SRC"
RUNNER_UID="$(stat -c '%u' "$RUNNER_SRC")"
RUNNER_MODE="$(stat -c '%a' "$RUNNER_SRC")"
case "$RUNNER_MODE" in
  *[2367]?|*[2367]) fail "拒绝安装：执行器脚本对组或其他用户可写（$RUNNER_SRC mode=$RUNNER_MODE）" ;;
esac
if [ "$RUNNER_UID" != "0" ] && [ "${ALLOW_NONROOT_RUNNER:-0}" != "1" ]; then
  fail "拒绝安装：执行器脚本属主非 root（uid=$RUNNER_UID）。人工审阅后可设 ALLOW_NONROOT_RUNNER=1 继续"
fi
RUNNER_SHA="$(sha256sum "$RUNNER_SRC" | awk '{print $1}')"
log "执行器校验通过（uid=$RUNNER_UID, mode=$RUNNER_MODE, sha256=$RUNNER_SHA）"
if [ -f "$RUNNER_DEST" ] && command -v diff >/dev/null 2>&1; then
  diff -u "$RUNNER_DEST" "$RUNNER_SRC" || true
fi
install -d -o root -g root -m 0755 "$(dirname "$RUNNER_DEST")"
install -o root -g root -m 0750 "$RUNNER_SRC" "$RUNNER_DEST"
log "已安装 root 独占执行器 $RUNNER_DEST（0750）"

# ---- 3. 模板化安装 systemd 单元 ---------------------------------------------
ESC_APP="$(escape_sed_repl "$APP_DIR")"
ESC_STATE="$(escape_sed_repl "$STATE_DIR")"
ESC_USER="$(escape_sed_repl "$RUN_AS")"
ESC_SVC="$(escape_sed_repl "$SERVICE")"
ESC_RUNNER="$(escape_sed_repl "$RUNNER_DEST")"

install_templated_unit() {
  local unit="$1"
  local src="$APP_DIR/deploy/$unit"
  local dst="$SYSTEMD_DIR/$unit"
  local tmp
  [ -f "$src" ] || fail "缺少单元文件：$src"
  tmp="$(mktemp)"
  sed \
    -e "s|^WorkingDirectory=.*|WorkingDirectory=$ESC_APP|" \
    -e "s|^Environment=APP_DIR=.*|Environment=APP_DIR=$ESC_APP|" \
    -e "s|^Environment=UPDATE_STATE_DIR=.*|Environment=UPDATE_STATE_DIR=$ESC_STATE|" \
    -e "s|^Environment=SERVICE=.*|Environment=SERVICE=$ESC_SVC|" \
    -e "s|^Environment=RUN_AS=.*|Environment=RUN_AS=$ESC_USER|" \
    -e "s|^ExecStart=.*|ExecStart=$ESC_RUNNER|" \
    -e "s|^PathChanged=.*|PathChanged=$ESC_STATE/request.json|" \
    "$src" > "$tmp"
  install -o root -g root -m 0644 "$tmp" "$dst"
  rm -f "$tmp"
  log "已安装 $dst"
}

install_templated_unit cardien-update.service
install_templated_unit cardien-update.path

# ---- 4. API 单元补 StateDirectory（备份放 /var/backups/cardien，不污染 /etc/systemd/system）----
API_UNIT="$SYSTEMD_DIR/${SERVICE}.service"
if [ -f "$API_UNIT" ]; then
  if grep -q '^StateDirectory=' "$API_UNIT"; then
    log "${SERVICE}.service 已含 StateDirectory，跳过"
  elif ! grep -q '^\[Service\]' "$API_UNIT"; then
    fail "${API_UNIT} 缺少 [Service] 段，无法自动追加 StateDirectory=cardien"
  else
    install -d -o root -g root -m 0750 "$BACKUP_DIR"
    cp -a "$API_UNIT" "$BACKUP_DIR/${SERVICE}.service.bak.$(date +%Y%m%d%H%M%S)"
    # 插到 [Service] 段之后的第一行配置位置
    sed -i '/^\[Service\]/a StateDirectory=cardien' "$API_UNIT"
    grep -q '^StateDirectory=cardien$' "$API_UNIT" \
      || fail "未能向 ${API_UNIT} 写入 StateDirectory=cardien，请检查文件格式（备份位于 $BACKUP_DIR）"
    log "已为 ${SERVICE}.service 追加 StateDirectory=cardien（备份位于 $BACKUP_DIR）"
  fi
else
  log "未找到 $API_UNIT，请确认 API 单元已部署；本次仅安装更新触发单元"
fi

# ---- 5. 生效 ----------------------------------------------------------------
log "systemctl daemon-reload"
systemctl daemon-reload

log "启用 cardien-update.path"
systemctl enable --now cardien-update.path

# 注意：不要写成 `systemctl list-unit-files | grep -q "^${SERVICE}.service"`。
# 脚本开了 pipefail，grep -q 命中后立即退出会让上游 systemctl 收到 SIGPIPE（141），
# 整条管道判为失败，if 分支被静默跳过 —— 2026-12-08 线上实测 API 因此没有被重启。
if systemctl cat "${SERVICE}.service" >/dev/null 2>&1; then
  log "重启 $SERVICE"
  systemctl restart "$SERVICE"
else
  log "[WARN] 未找到 ${SERVICE}.service，跳过重启"
fi

log "完成。当前状态："
systemctl --no-pager --lines=0 status cardien-update.path || true
log "现在可在管理后台「系统更新」卡片点击「立即更新」"
