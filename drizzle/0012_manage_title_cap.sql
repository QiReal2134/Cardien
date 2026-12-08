-- ============================================================================
-- 0012_manage_title_cap.sql · 称号库拆分为独立权限位 MANAGE_TITLE (1<<32)
-- 称号库原先挂在 MANAGE_USER 之下；拆分后为所有既有后台账号补齐该位，
-- 保证升级后管理员的称号库访问能力不丢失。
-- 幂等：重复执行不会产生副作用。
-- ============================================================================

UPDATE users
SET permissions = permissions | 4294967296::bigint,
    updated_at  = NOW()
WHERE (role IN ('admin', 'super_admin') OR (permissions & 1048576::bigint) <> 0)
  AND (permissions & 4294967296::bigint) = 0;
