#!/usr/bin/env bash
# =============================================================================
# Cardien · 一键更新单元安装脚本（需 root 执行）
#
#   sudo bash /var/www/cardien/deploy/install-update-units.sh
#
# 做五件事：
#   1. 安全校验并创建状态目录 /var/lib/cardien/update（拒绝符号链接，支持 RUN_AS 与 API_GROUP 权限分离）
#   2. 将 update-runner.sh 以 root:root 0750 安装到 /usr/local/libexec/cardien-update-runner.sh
#   3. 按当前环境变量模板化安装 cardien-update.service / cardien-update.path
#   4. 给 cardien-api.service 补 StateDirectory=cardien（备份存至 /var/backups/cardien）
#   5. daemon-reload + 启用 path 单元 + 重启 API
#
# 权限分离示例（API 以 cardien:cardien 运行，更新器以 cardien-deploy 运行）：
#   sudo usermod -aG cardien cardien-deploy
#   sudo chown root:cardien /etc/cardien/api.env && sudo chmod 0640 /etc/cardien/api.env
#   sudo RUN_AS=cardien-deploy API_GROUP=cardien bash /var/www/cardien/deploy/install-update-units.sh
#
# 注意：若仓库更新了 deploy/update-runner.sh，需由运维人工审阅后重新执行本脚本同步。
# =============================================================================

set -Eeuo pipefail

APP_DIR="${APP_DIR:-/var/www/cardien}"
STATE_DIR="${UPDATE_STATE_DIR:-/var/lib/cardien/update}"
RUN_AS="${RUN_AS:-cardien}"
API_GROUP="${API_GROUP:-cardien}"
ENV_FILE="${ENV_FILE:-/etc/cardien/api.env}"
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
if command -v getent >/dev/null 2>&1; then
  getent group "$API_GROUP" >/dev/null 2>&1 || fail "API 运行组不存在：$API_GROUP"
else
  grep -q "^${API_GROUP}:" /etc/group 2>/dev/null || fail "API 运行组不存在：$API_GROUP"
fi

STATE_DIR="${STATE_DIR%/}"
[ -n "$STATE_DIR" ] || fail "状态目录不能为根目录 /"

# 严格校验路径与账号/服务名，防止换行符、空白或 systemd 元字符破坏 unit 文件结构
for p in "$APP_DIR" "$STATE_DIR" "$RUNNER_DEST" "$ENV_FILE"; do
  case "$p" in
    *$'\n'*|*$'\r'*|*..*|*//*|*/.|*/./* ) fail "路径不能包含换行符、..、. 或连续斜杠：$p" ;;
  esac
  [[ "$p" =~ ^/[A-Za-z0-9._/-]+$ ]] || fail "路径仅允许绝对路径与安全字符（禁止空格/元字符）：$p"
done
for v in "$RUN_AS" "$API_GROUP" "$SERVICE"; do
  case "$v" in
    *$'\n'*|*$'\r'* ) fail "名称不能包含换行符：$v" ;;
  esac
  [[ "$v" =~ ^[A-Za-z0-9._@-]+$ ]] || fail "账号、用户组或服务名含非法字符：$v"
done

escape_sed_repl() {
  printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'
}

# ---- 1. 状态目录（严禁跟随符号链接，防 cardien 通过 /var/lib/cardien 下符号链接提权）----
verify_no_symlink_components() {
  local target="$1"
  local cur="" seg
  local -a segments=()
  IFS='/' read -r -a segments <<< "$target"
  for seg in "${segments[@]}"; do
    [ -n "$seg" ] || continue
    cur="$cur/$seg"
    if [ -L "$cur" ]; then
      fail "拒绝操作包含符号链接的状态目录路径：$cur（目标：$target）"
    fi
    if [ -e "$cur" ] && [ ! -d "$cur" ]; then
      fail "状态目录路径分量不是目录：$cur（目标：$target）"
    fi
  done
}

ensure_safe_state_dir() {
  local target="$1" owner="$2" group="$3" mode="$4"
  verify_no_symlink_components "$target"

  local cur="" seg
  local -a segments=()
  IFS='/' read -r -a segments <<< "$target"
  for seg in "${segments[@]}"; do
    [ -n "$seg" ] || continue
    cur="$cur/$seg"
    if [ -L "$cur" ]; then
      fail "拒绝创建或跨越符号链接：$cur"
    fi
    if [ ! -e "$cur" ]; then
      if [ "$cur" = "$target" ]; then
        mkdir -m "$mode" "$cur"
      else
        mkdir -m 0755 "$cur"
      fi
    fi
    [ -d "$cur" ] && [ ! -L "$cur" ] || fail "目录校验失败（疑似符号链接竞争）：$cur"
  done

  [ ! -L "$target" ] && [ -d "$target" ] || fail "状态目录不是有效目录：$target"
  [ "$(stat -c '%F' "$target")" = "directory" ] || fail "状态目录 lstat 类型非法：$target"
  if command -v realpath >/dev/null 2>&1; then
    local resolved
    resolved="$(realpath -e "$target")" || fail "无法解析状态目录真实路径：$target"
    [ "$resolved" = "$target" ] || fail "状态目录真实路径不一致（存在符号链接）：$target -> $resolved"
  fi

  # 仅使用不跟随符号链接的 chown -h，并在 chmod 前后复核 lstat 类型
  chown -h "${owner}:${group}" "$target"
  [ ! -L "$target" ] && [ "$(stat -c '%F' "$target")" = "directory" ] || fail "赋权后状态目录校验失败：$target"
  chmod "$mode" "$target"
  [ ! -L "$target" ] && [ "$(stat -c '%F' "$target")" = "directory" ] || fail "设置权限后状态目录校验失败：$target"
}

if [ "$RUN_AS" = "$API_GROUP" ]; then
  STATE_GROUP="$RUN_AS"
  STATE_MODE="0755"
else
  STATE_GROUP="$API_GROUP"
  STATE_MODE="0770"
fi
log "创建状态目录 $STATE_DIR（${RUN_AS}:${STATE_GROUP} ${STATE_MODE}）"
ensure_safe_state_dir "$STATE_DIR" "$RUN_AS" "$STATE_GROUP" "$STATE_MODE"

if [ "$RUN_AS" != "$API_GROUP" ]; then
  if ! id -nG "$RUN_AS" 2>/dev/null | tr ' ' '\n' | grep -Fqx "$API_GROUP"; then
    log "[WARN] 部署账号 $RUN_AS 未加入组 $API_GROUP；为使迁移脚本可只读 $ENV_FILE（0640 root:$API_GROUP），请执行：sudo usermod -aG $API_GROUP $RUN_AS"
  fi
  if [ -f "$ENV_FILE" ] && [ ! -L "$ENV_FILE" ]; then
    ENV_GRP="$(stat -c '%G' "$ENV_FILE" 2>/dev/null || true)"
    ENV_MODE="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || true)"
    case "$ENV_MODE" in
      *[4567]?)
        if [ "$ENV_GRP" != "$API_GROUP" ]; then
          log "[WARN] $ENV_FILE 属组为 ${ENV_GRP:-未知}（期望 $API_GROUP），建议执行：sudo chown root:$API_GROUP $ENV_FILE && sudo chmod 0640 $ENV_FILE"
        fi
        ;;
      *)
        log "[WARN] $ENV_FILE 权限为 ${ENV_MODE:-未知}（组不可读），$RUN_AS 将无法执行迁移；建议执行：sudo chown root:$API_GROUP $ENV_FILE && sudo chmod 0640 $ENV_FILE"
        ;;
    esac
  fi
fi

# ---- 校验仓库内文件（防符号链接、非法写权限与未审阅的非 root 文件）--------
verify_repo_file() {
  local src="$1" label="$2" allow_nonroot_var="$3"
  [ -f "$src" ] && [ ! -L "$src" ] || fail "缺少或非法的${label}：$src"
  local file_uid file_mode file_sha
  file_uid="$(stat -c '%u' "$src")"
  file_mode="$(stat -c '%a' "$src")"
  case "$file_mode" in
    *[2367]?|*[2367]) fail "拒绝安装：${label}对组或其他用户可写（$src mode=$file_mode）" ;;
  esac
  if [ "$file_uid" != "0" ] && [ "${!allow_nonroot_var:-0}" != "1" ] && [ "${ALLOW_NONROOT_RUNNER:-0}" != "1" ]; then
    fail "拒绝安装：${label}属主非 root（uid=$file_uid）。人工审阅后可设 ${allow_nonroot_var}=1 继续"
  fi
  file_sha="$(sha256sum "$src" | awk '{print $1}')"
  log "${label}校验通过（uid=$file_uid, mode=$file_mode, sha256=$file_sha）"
}

# ---- 2. 安装 root 独占的更新执行器 ------------------------------------------
RUNNER_SRC="$APP_DIR/deploy/update-runner.sh"
verify_repo_file "$RUNNER_SRC" "执行器脚本" "ALLOW_NONROOT_RUNNER"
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
  verify_repo_file "$src" "systemd 单元模板 $unit" "ALLOW_NONROOT_UNITS"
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
  if [ -f "$dst" ] && command -v diff >/dev/null 2>&1; then
    diff -u "$dst" "$tmp" || true
  fi
  install -o root -g root -m 0644 "$tmp" "$dst"
  rm -f "$tmp"
  log "已安装 $dst"
}

install_templated_unit cardien-update.service
install_templated_unit cardien-update.path

# ---- 4. API 单元补 StateDirectory / ReadWritePaths（备份放 /var/backups/cardien）----
API_UNIT="$SYSTEMD_DIR/${SERVICE}.service"
if [ -f "$API_UNIT" ]; then
  if ! grep -q '^\[Service\]' "$API_UNIT"; then
    fail "${API_UNIT} 缺少 [Service] 段，无法自动配置状态目录写权限"
  fi
  API_UNIT_BACKED_UP=0
  backup_api_unit_once() {
    if [ "$API_UNIT_BACKED_UP" -eq 0 ]; then
      install -d -o root -g root -m 0750 "$BACKUP_DIR"
      cp -a "$API_UNIT" "$BACKUP_DIR/${SERVICE}.service.bak.$(date +%Y%m%d%H%M%S)"
      API_UNIT_BACKED_UP=1
    fi
  }

  if grep -q '^StateDirectory=' "$API_UNIT"; then
    log "${SERVICE}.service 已含 StateDirectory，跳过"
  else
    backup_api_unit_once
    # 插到 [Service] 段之后的第一行配置位置
    sed -i '/^\[Service\]/a StateDirectory=cardien' "$API_UNIT"
    grep -q '^StateDirectory=cardien$' "$API_UNIT" \
      || fail "未能向 ${API_UNIT} 写入 StateDirectory=cardien，请检查文件格式（备份位于 $BACKUP_DIR）"
    log "已为 ${SERVICE}.service 追加 StateDirectory=cardien（备份位于 $BACKUP_DIR）"
  fi

  # 若自定义了非 /var/lib/cardien 的 UPDATE_STATE_DIR，ProtectSystem=strict 下需额外授权 ReadWritePaths
  case "$STATE_DIR" in
    /var/lib/cardien|/var/lib/cardien/*)
      ;;
    *)
      if grep -Fqx "ReadWritePaths=$STATE_DIR" "$API_UNIT"; then
        log "${SERVICE}.service 已含 ReadWritePaths=$STATE_DIR，跳过"
      else
        backup_api_unit_once
        sed -i "/^\[Service\]/a ReadWritePaths=$ESC_STATE" "$API_UNIT"
        grep -Fqx "ReadWritePaths=$STATE_DIR" "$API_UNIT" \
          || fail "未能向 ${API_UNIT} 写入 ReadWritePaths=$STATE_DIR（备份位于 $BACKUP_DIR）"
        log "已为 ${SERVICE}.service 追加 ReadWritePaths=$STATE_DIR（备份位于 $BACKUP_DIR）"
      fi
      ;;
  esac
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
  if [ "$RUN_AS" != "$API_GROUP" ]; then
    ensure_safe_state_dir "$STATE_DIR" "$RUN_AS" "$STATE_GROUP" "$STATE_MODE"
  fi
else
  log "[WARN] 未找到 ${SERVICE}.service，跳过重启"
fi

log "完成。当前状态："
systemctl --no-pager --lines=0 status cardien-update.path || true
log "现在可在管理后台「系统更新」卡片点击「立即更新」"
