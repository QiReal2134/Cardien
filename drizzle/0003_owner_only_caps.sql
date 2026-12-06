-- ============================================================================
-- 0003_owner_only_caps.sql · 板块管理与站点配置收归站长（super_admin）
-- 清除所有非站长账号上的 MANAGE_BLOCK (1<<16) 与 MANAGE_CONFIG (1<<28) 权限位，
-- 使普通管理员（admin）仅保留用户管理与内容审核能力。
-- 幂等：重复执行不会产生副作用。
-- ============================================================================

UPDATE users
SET permissions = permissions & ~(65536::bigint | 268435456::bigint),
    updated_at  = NOW()
WHERE role <> 'super_admin'
  AND (permissions & (65536::bigint | 268435456::bigint)) <> 0;
