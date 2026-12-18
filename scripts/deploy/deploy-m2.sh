#!/usr/bin/env bash
# 从已签名的正式发行包升级指定的 M2 Max。连接、校验或升级失败均不通过退出钩子删除文件。
set -euo pipefail
umask 077

fail() { printf '%s\n' "$1" >&2; exit 2; }
[[ -z "${CORE_SSH_TARGET:-}" || "$CORE_SSH_TARGET" == m2max ]] || fail '请核对 SSH 目标，M2 Max 仅接受 m2max'
dir="$(cd -- "$(dirname -- "$0")" && pwd -P)"
sources=("$dir/upgrade_retention.py" "$dir/upgrade_macos.py" "$dir/upgrade_m2.py")
case "${1:-}" in
  --m2-check|--m2-resume)
    [[ $# -eq 1 ]] || fail '检查或续验不接受额外参数'
    action="${1#--m2-}"
    ;;
  --m2-enroll)
    [[ $# -eq 2 && "$2" =~ ^[0-9a-f]{64}$ ]] || fail '请提供首次只读检查得到的回滚点指纹'
    action="enroll $2"
    ;;
  --m2-upgrade)
    [[ $# -eq 2 ]] || fail '请提供正式签名的 Mousa.zip 和同目录 .zip.sha256 文件'
    archive="$2"
    [[ "$archive" = /*.zip && -f "$archive" && ! -L "$archive" &&
       -f "$archive.sha256" && ! -L "$archive.sha256" ]] || fail '需要绝对路径的安装包及摘要文件'
    expected="$(/usr/bin/awk 'NR == 1 {print $1} END {if (NR != 1) exit 2}' "$archive.sha256")"
    [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || fail '发行包摘要无效'
    size="$(/usr/bin/stat -f %z "$archive")"
    [[ "$size" =~ ^[1-9][0-9]*$ && "$size" -le 2147483648 ]] || fail '发行包大小超出允许范围'
    actual="$(/usr/bin/shasum -a 256 < "$archive" | /usr/bin/awk '{print $1}')"
    [[ "$actual" == "$expected" ]] || fail '发行包与归档摘要不符'
    action="install $expected $size"
    ;;
  *) fail 'M2 Max 请使用 --m2-check、--m2-enroll、--m2-upgrade 或 --m2-resume' ;;
esac

# 三份工具源文件通过标准输入直接载入内存，随后按长度接收可选的安装包。
# 远端命令只拼接固定操作名、已校验的十六进制摘要和数字，不传本机文件路径。
lengths=""
for src in "${sources[@]}"; do
  [[ -f "$src" && ! -L "$src" ]] || fail '缺少升级组件'
  length="$(/usr/bin/wc -c < "$src" | /usr/bin/tr -d ' ')"
  [[ "$length" =~ ^[1-9][0-9]{0,6}$ ]] || fail '升级组件长度错误'
  lengths="$lengths $length"
done
boot='import sys, types
sizes = [int(x) for x in sys.argv[1:4]]
del sys.argv[1:4]
for name, n in zip(("upgrade_retention", "upgrade_macos", "__main__"), sizes):
    code = sys.stdin.buffer.read(n)
    if len(code) != n:
        sys.exit("升级组件接收不完整")
    mod = types.ModuleType(name)
    sys.modules[name] = mod
    exec(compile(code, name + ".py", "exec"), mod.__dict__)'
if [[ -n "${archive:-}" && "${1:-}" == --m2-upgrade ]]; then
  sources+=("$archive")
fi
/bin/cat "${sources[@]}" | /usr/bin/ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes \
  -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 m2max \
  "/usr/bin/python3 -IB -c '$boot'$lengths $action"
