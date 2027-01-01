#!/usr/bin/env bash
# =============================================================================
# Cardien · 后台「一键更新」执行器（由 systemd cardien-update.service 以 root 拉起）
#
# 安全设计：
#   - 本脚本由 install-update-units.sh 安装至 root 独占的
#     /usr/local/libexec/cardien-update-runner.sh（root:root 0750），
#     绝不直接执行 cardien 可写的仓库内副本；
#   - 互斥锁位于 root 独占的 /run/cardien-update（RuntimeDirectoryMode=0700）；
#   - 任何对 $STATE_DIR（cardien 可写）内文件的读/写/截断/重命名，一律先降权为
#     $RUN_AS 并拒绝符号链接（O_NOFOLLOW），root 永不在 $STATE_DIR 内执行
#     > / >> / chmod / rm -rf，彻底阻断符号链接提权；
#   - 进阶隔离：可将代码属主与部署账号拆分为独立账号（如 RUN_AS=cardien-deploy），
#     API 运行账号仅保留对代码只读与 $STATE_DIR 可写权限。
# =============================================================================

set -Eeuo pipefail

APP_DIR="${APP_DIR:-/var/www/cardien}"
STATE_DIR="${UPDATE_STATE_DIR:-/var/lib/cardien/update}"
RUNTIME_DIR="${RUNTIME_DIR:-/run/cardien-update}"
SERVICE="${SERVICE:-cardien-api}"
RUN_AS="${RUN_AS:-cardien}"

REQUEST_FILE="$STATE_DIR/request.json"
STATUS_FILE="$STATE_DIR/status.json"
LOG_FILE="$STATE_DIR/update.log"
LOCK_FILE="$RUNTIME_DIR/update.lock"
LOCK_MODE=""

# ---- 0. 降权执行工具（必须在触碰 STATE_DIR 之前定义；显式关闭锁 fd 9 防句柄泄漏）----
run_as_cardien() {
  if command -v runuser >/dev/null 2>&1; then
    runuser -u "$RUN_AS" -- "$@" 9>&-
  elif command -v sudo >/dev/null 2>&1; then
    sudo -u "$RUN_AS" -- "$@" 9>&-
  else
    echo "[runner][FATAL] 缺少 runuser 与 sudo，无法切换到 $RUN_AS 身份" >&2
    return 127
  fi
}

# 确保 root 独占运行目录（systemd RuntimeDirectoryMode=0700 已创建；手动调试时兜底）
if [ ! -d "$RUNTIME_DIR" ]; then
  install -d -o root -g root -m 0700 "$RUNTIME_DIR"
fi

# ---- 1. root 独占互斥锁：使用内核 flock -n 消除空 PID TOCTOU -----------------
acquire_lock() {
  if [ -L "$LOCK_FILE" ]; then
    echo "[runner][FATAL] 锁路径不得为符号链接：$LOCK_FILE" >&2
    return 1
  fi
  if command -v flock >/dev/null 2>&1; then
    # 兼容从旧版目录锁升级：若残留无活进程的历史锁目录则清理
    if [ -d "$LOCK_FILE" ]; then
      local old_holder=""
      old_holder="$(cat "$LOCK_FILE/pid" 2>/dev/null || true)"
      if [ -n "$old_holder" ] && kill -0 "$old_holder" 2>/dev/null; then
        return 1
      fi
      rm -rf "$LOCK_FILE" 2>/dev/null || return 1
    fi
    exec 9<>"$LOCK_FILE" || return 1
    if flock -n 9; then
      LOCK_MODE="flock"
      printf '%s\n' "$$" > "$LOCK_FILE" 2>/dev/null || true
      return 0
    fi
    exec 9>&- 2>/dev/null || true
    return 1
  fi

  # 兜底：无 flock 环境采用 noclobber 原子创建文件锁 + 60s 空 PID 保护窗口
  if ( set -o noclobber; printf '%s\n' "$$" > "$LOCK_FILE" ) 2>/dev/null; then
    LOCK_MODE="file"
    return 0
  fi
  local holder=""
  holder="$(cat "$LOCK_FILE" 2>/dev/null || true)"
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
    return 1
  fi
  if [ -z "$holder" ]; then
    local mtime now
    mtime="$(stat -c '%Y' "$LOCK_FILE" 2>/dev/null || echo 0)"
    now="$(date +%s)"
    if [ "$((now - mtime))" -lt 60 ]; then
      return 1
    fi
  fi
  echo "[runner][WARN] 检测到僵死锁（pid=${holder:-未知}），强制接管" >&2
  rm -f "$LOCK_FILE" 2>/dev/null || true
  if ( set -o noclobber; printf '%s\n' "$$" > "$LOCK_FILE" ) 2>/dev/null; then
    LOCK_MODE="file"
    return 0
  fi
  return 1
}

release_lock() {
  if [ "$LOCK_MODE" = "flock" ]; then
    flock -u 9 2>/dev/null || true
    exec 9>&- 2>/dev/null || true
  elif [ "$LOCK_MODE" = "file" ]; then
    rm -f "$LOCK_FILE" 2>/dev/null || true
  fi
}

if ! acquire_lock; then
  echo "[runner][FATAL] 已有更新进程正在执行（锁文件 $LOCK_FILE 已被占用），本次触发被忽略" >&2
  exit 0
fi
trap release_lock EXIT

# 状态目录检查（不以 root 在 STATE_DIR 内创建或 chmod 任意文件）
if [ ! -d "$STATE_DIR" ] || [ -L "$STATE_DIR" ]; then
  echo "[runner][FATAL] 状态目录不存在或为非法符号链接：$STATE_DIR" >&2
  exit 1
fi

# ---- 2. 降权安全读写状态 / 请求 / 日志文件（全部以 cardien + O_NOFOLLOW 执行）----
write_status() {
  local state="$1" step="$2" message="$3"
  run_as_cardien env \
    S_FILE="$STATUS_FILE" S_STATE="$state" S_STEP="$step" S_MSG="$message" \
    S_COMPONENT="$COMPONENT" S_REQ="${REQ_ID:-}" S_FROM="${FROM_VERSION:-}" S_TO="${TO_VERSION:-}" \
    S_STARTED="${STARTED_AT:-}" S_FINISHED="${FINISHED_AT:-}" S_LOG="$LOG_FILE" \
    node -e '
      const fs = require("fs");
      const p = process.env.S_FILE;
      const readRegular = (filePath) => {
        try {
          const st = fs.lstatSync(filePath);
          if (!st.isFile()) return null;
          return fs.readFileSync(filePath, "utf8");
        } catch {
          return null;
        }
      };
      let cur = {};
      const curRaw = readRegular(p);
      if (curRaw !== null) {
        try { cur = JSON.parse(curRaw) || {}; } catch { cur = {}; }
      }
      let logTail = null;
      if (process.env.S_LOG) {
        const logRaw = readRegular(process.env.S_LOG);
        if (logRaw !== null) logTail = logRaw.slice(-3500);
      }
      const next = {
        ...cur,
        component: process.env.S_COMPONENT,
        state: process.env.S_STATE,
        step: process.env.S_STEP,
        message: process.env.S_MSG,
        requestId: process.env.S_REQ || cur.requestId || null,
        fromVersion: process.env.S_FROM || cur.fromVersion || null,
        toVersion: process.env.S_TO || cur.toVersion || null,
        startedAt: process.env.S_STARTED || cur.startedAt || null,
        finishedAt: process.env.S_FINISHED || cur.finishedAt || null,
        updatedAt: new Date().toISOString(),
        ...(logTail === null ? {} : { logTail }),
      };
      const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
      const fd = fs.openSync(tmp, flags, 0o644);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(next)}\n`, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, p);
    '
}

read_request() {
  run_as_cardien env REQ_FILE="$REQUEST_FILE" node -e '
    const fs = require("fs");
    const file = process.env.REQ_FILE;
    if (!fs.lstatSync(file).isFile()) process.exit(1);
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const { id, targetTag, component = "core" } = data;
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) process.exit(1);
    if (component !== "core" && component !== "gxsc" && component !== "game") process.exit(1);
    if (targetTag != null && (typeof targetTag !== "string" || !/^[a-zA-Z0-9.-]+$/.test(targetTag))) process.exit(1);
    console.log([id, component, targetTag || ""].join(" "));
  '
}

read_version() {
  local manifest=package.json
  case "$COMPONENT" in
    gxsc) manifest=GXSC-plugin/manifest.json ;;
    game) manifest=Game-plugin/manifest.json ;;
  esac
  run_as_cardien env PKG_FILE="$APP_DIR/$manifest" node -e '
    const fs = require("fs");
    try {
      const st = fs.lstatSync(process.env.PKG_FILE);
      if (!st.isFile()) process.exit(0);
      const pkg = JSON.parse(fs.readFileSync(process.env.PKG_FILE, "utf8"));
      if (typeof pkg.version === "string") process.stdout.write(pkg.version);
    } catch { /* 读不到就留空 */ }
  ' 2>/dev/null || true
}

reset_log_file() {
  run_as_cardien env LOG_PATH="$LOG_FILE" node -e '
    const fs = require("fs");
    const p = process.env.LOG_PATH;
    try { fs.unlinkSync(p); } catch (e) { if (!e || e.code !== "ENOENT") throw e; }
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(p, flags, 0o644);
    fs.closeSync(fd);
  '
}

COMPONENT=core
if ! REQUEST="$(read_request)"; then
  write_status failed validate "更新请求无效"
  exit 1
fi
read -r REQ_ID COMPONENT TARGET_TAG <<< "$REQUEST"
FROM_VERSION="$(read_version)"
STARTED_AT="$(node -e 'process.stdout.write(new Date().toISOString())')"

validate_target_tag() {
  local tag="$1"
  local LC_ALL=C
  [ -n "$tag" ] || return 1
  [ "${#tag}" -le 64 ] || return 1
  case "$tag" in
    *$'\n'*|*$'\r'*|*..* ) return 1 ;;
  esac
  [[ "$tag" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || return 1
  return 0
}

# 严格校验 targetTag（纵深防御，不依赖 API 层单点校验）
if [ -n "$TARGET_TAG" ]; then
  if ! validate_target_tag "$TARGET_TAG"; then
    FINISHED_AT="$(node -e 'process.stdout.write(new Date().toISOString())')"
    write_status "failed" "validate" "目标版本号格式非法，已拒绝执行"
    echo "[runner][FATAL] 非法 targetTag: $TARGET_TAG" >&2
    exit 1
  fi
fi

reset_log_file
write_status "running" "start" "已接管更新任务"

# ---- 3. 以 RUN_AS 身份执行更新，保留更新事务直到 API 健康检查结束 ----
restart_healthy() {
  systemctl restart "$SERVICE" || return 1
  for attempt in {1..30}; do
    if curl -fsS --max-time 2 "${HEALTH_URL:-http://127.0.0.1:8788/api/health}" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

start_update() {
local env_args=(
  "APP_DIR=$APP_DIR"
  "SERVICE=$SERVICE"
  "UPDATE_STATE_DIR=${STATE_DIR:-}"
  "UPDATE_COMPONENT=$COMPONENT"
  "RELEASE_TAG=$TARGET_TAG"
  "UPDATE_STATUS_FILE=$STATUS_FILE"
  "SKIP_RESTART=1"
  "RESTART_PROTOCOL=1"
  "FORCE_UPDATE=1"
)
local var
for var in \
  ENV_FILE \
  REPO \
  UPDATE_CHECK_REPO \
  VERIFY_GIT_TAG \
  ASSET_SIG_PUBKEY \
  ALLOW_UNSIGNED_ASSET \
  UPDATE_STEPS_FILE \
  UPDATE_STEPS_STATE_FILE \
  UPDATE_STEPS_FORCE \
  HTTP_PROXY \
  HTTPS_PROXY \
  NO_PROXY \
  http_proxy \
  https_proxy \
  no_proxy; do
  if [ -n "${!var:-}" ]; then
    env_args+=("${var}=${!var}")
  fi
done
run_as_cardien env \
  "${env_args[@]}" \
  node -e '
    const fs = require("fs");
    const { spawnSync } = require("child_process");
    const [logPath, scriptPath] = process.argv.slice(1);
    let scriptStat;
    try {
      scriptStat = fs.lstatSync(scriptPath);
    } catch {
      console.error(`[runner][FATAL] 缺少更新脚本: ${scriptPath}`);
      process.exit(1);
    }
    if (!scriptStat.isFile()) {
      console.error(`[runner][FATAL] 更新脚本不得为符号链接或非常规文件: ${scriptPath}`);
      process.exit(1);
    }
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(logPath, flags);
    let status = 1;
    try {
      // 显式用 bash 调用：不再依赖仓库内 update.sh 的可执行位，
      // 避免 git 模式退化为 100644 时后台一键更新直接以退出码 126 失败。
      if (!fs.readFileSync(scriptPath,"utf8").includes("RESTART_PROTOCOL")) {
        console.error("请同步安装新版 update.sh 和 update-runner.sh");
        process.exit(1);
      }
      const res = spawnSync("bash", [scriptPath], { stdio: ["ignore", fd, fd, 1, 0] });
      status = typeof res.status === "number" ? res.status : 1;
    } finally {
      fs.closeSync(fd);
    }
    process.exit(status);
  ' "$LOG_FILE" "$APP_DIR/deploy/update.sh"
}

# The worker cannot choose a command or service. Its only request is a literal ready.
# Keep control messages out of the application-writable status and log files.
coproc WORKER { start_update; }
worker_pid=$WORKER_PID
reader=${WORKER[0]}
writer=${WORKER[1]}
decision=abort
restored=""
if IFS= read -r signal <&"$reader" && [ "$signal" = ready ]; then
  write_status "running" "restart" "重启 API 服务"
  if restart_healthy; then decision=commit; fi
  printf '%s\n' "$decision" >&"$writer" || decision=abort
  if [ "$decision" = abort ]; then
    IFS= read -r restored <&"$reader" || restored=""
  fi
fi
UPDATE_EXIT=0
wait "$worker_pid" || UPDATE_EXIT=$?
if [ "$decision" != commit ] && [ "$UPDATE_EXIT" = 0 ]; then UPDATE_EXIT=1; fi

TO_VERSION="$(read_version)"
FINISHED_AT="$(node -e 'process.stdout.write(new Date().toISOString())')"

if [ "$UPDATE_EXIT" -ne 0 ]; then
  message="更新失败（退出码 $UPDATE_EXIT），请查看更新日志"
  if [ "$restored" = restored ]; then
    message="健康检查失败，程序已回滚，请核对数据库和服务"
    if [ "$COMPONENT" != core ] || [ "${RESTART_PREVIOUS_CORE:-0}" = 1 ]; then
      if restart_healthy; then message="健康检查失败，已恢复旧版本服务"; fi
    fi
  fi
  write_status "failed" "update" "$message"
  exit "$UPDATE_EXIT"
fi

# 检查 update.sh 是否因存在需 root 人工执行的步骤而写入了 step=manual
MANUAL_MSG="$(run_as_cardien env S_FILE="$STATUS_FILE" node -e '
  const fs = require("fs");
  try {
    const st = fs.lstatSync(process.env.S_FILE);
    if (!st.isFile()) process.exit(0);
    const cur = JSON.parse(fs.readFileSync(process.env.S_FILE, "utf8")) || {};
    if (cur.step === "manual" && typeof cur.message === "string" && cur.message) {
      process.stdout.write(cur.message);
    }
  } catch {}
' 2>/dev/null || true)"

if [ -n "$MANUAL_MSG" ]; then
  write_status "success" "manual" "${MANUAL_MSG}（API 已重启）"
else
  write_status "success" "done" "更新完成，API 已重启"
fi
