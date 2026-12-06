#!/system/bin/sh
# 安装时统一模块内文件权限
set_perm_recursive "$MODPATH" 0 0 0755 0644
set_perm "$MODPATH/service.sh" 0 0 0755
set_perm "$MODPATH/dsh-root.sh" 0 0 0755
set_perm "$MODPATH/lib.sh" 0 0 0755
set_perm "$MODPATH/uninstall.sh" 0 0 0755
