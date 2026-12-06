# Mousa Batch B — M5 Ultra 音频分析压测与 Stage 1 特征工厂

独立只读脚本，专用于 **Mac Studio M5 Ultra**：
- 绝不修改 `collection.v1.sqlite`（强制 `mode=ro&immutable=1`）或 NAS 原文件；
- 绝不接触 DGX；
- 严格遵守 `nice -n 15`、单模型顺序执行、NAS SMB 解码并发 `<= 4`，保护 M5 Ultra 上的 LifeWeave 常驻模型与 Roon/Mousa 实时播放。

## 用法

```bash
# 1. 生成 1,000 首分层抽样清单并运行 100 首快速实测 + NAS 起播干扰探针
python3 tools/audio-analysis-bench/benchmark_report.py \
  --manifest-count 1000 \
  --analyze-limit 100 \
  --workers 4 \
  --output-dir /tmp/mousa-batch-b-bench

# 2. 运行完整 1,000 首实测
python3 tools/audio-analysis-bench/benchmark_report.py \
  --manifest-count 1000 \
  --analyze-limit 1000 \
  --workers 4 \
  --output-dir /tmp/mousa-batch-b-1000
```
