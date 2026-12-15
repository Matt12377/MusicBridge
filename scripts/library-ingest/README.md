# Mousa 7.7 本地音乐核查

这些脚本使用 Python 3 标准库。M2 Max 在线采集时使用正式进程打开的唯一目录索引，只读连接 SQLite。请在六库均在线、增量任务完成后执行。曲库目录、日志和摘要仅在本地交付。脚本不会触发扫描，不会修复或移动文件。

## 复核本次交付

在 Mac 工程目录执行下列命令，参数为已下载的本地证据目录。完整性核对先验证文件清单，再逐项核对清单与执行事件。程序退出状态非零表示至少一项待复核。

```sh
python3 -B scripts/library-ingest/verify.py "$EVIDENCE"
```

`audit.py` 检查文件、索引、歌手及专辑成员、扫描水位、向量与存量身份。`retained.py` 比较冷备与现库的私有歌词、封面覆盖、主版、历史节点与归档、分析记录和红心。`links.py` 从原始扫描路径、曲目主源关系和 CUE 帧边界核查可追溯性。它不推测同名版本，不把歌单或历史图节点数当作实际播放次数。`verify.py` 还读取导出的解析与解码记录，离线复核不会重新解码 NAS。

## 重新采集

在 M2 Max 上使用本机已安装的 Python 3。使用已确认挂载且可写的外置证据目录，保留原验收快照，以独立文件名保存新快照。现场运行这些命令前须让 Mousa 完成索引预热，保持 NAS 在线。

```sh
python3 -B audit.py --capture > "$NEW/after.gz"
python3 -B retained.py --capture > "$NEW/retained-after.gz"
python3 -B links.py --capture > "$NEW/links-after.gz"
/opt/homebrew/bin/python3 -B seal.py /Applications/Mousa.app/Contents/Resources
/opt/homebrew/bin/python3 -B check_rescued.py < "$EVIDENCE/plan.json" > "$NEW/A2-M2实库解析解码.jsonl"
```

`check_rescued.py` 与 `worker_check.py` 放在一起。校验使用正式媒体进程和本机 ffmpeg，读每首开头 3 秒，不启用声卡。解码核查与用户耳听验收分列。封签脚本核对 13 份原生清单，不处理签名。

## DSD 本机工具

`dst.c` 使用本机已有 XLD 代码树的 ISO DST 参考解码器。仅供有权使用该代码的本机环境构建，不包含第三方代码。要求双声道原始 DSD64、128、256 或 DST64，使用独占创建，输出已解包的 DSD 样本摘要和帧数。失败的临时文件应保留在隔离区供核查。先验证本机已挂载外置构建卷，再指定新的输出文件名。

```sh
test "$(df /Volumes/LifeWeave | tail -1 | awk '{print $NF}')" = /Volumes/LifeWeave || exit 1
root=/Volumes/LifeWeave/Developer/CommandLine
test -w "$root/Build" || exit 1
export TMPDIR="$root/tmp/"
dst=/Volumes/LifeWeave/VSCode/XLD/XLDDSDDecoder/DST
out=$(mktemp -d "$root/Build/mousa-dst-XXXXXX") || exit 1
clang -O3 -fmodules-cache-path="$root/Caches/clang" -I"$dst" scripts/library-ingest/dst.c "$dst"/*.c -o "$out/mousa-dst"
```

桌面端解析工具位于 M2 Max 当前用户的 `Library/Application Support/Mousa/Tools/mousa-dst`。它与 Homebrew 的 ffmpeg、ffprobe 分开校验，均在应用签名资源目录之外。应用更新不能重签 Resources 内已封签的原生程序。

### 在用索引与 CUE 末段

采集只统计 current.json 指向的声学索引。若采集中切换代次，或同一代有重复身份，核验失败。原始逐帧比较保留 CUE 末轨没有终点的提示。另用 CUE旧尾段只读核对.csv 的 ffprobe 采样数与音频时基精确相乘，原路径、未改变的源文件、末轨起点、旧声学终点均相符才计入补证。复核脚本不会用相似歌名或近似时长替代。
