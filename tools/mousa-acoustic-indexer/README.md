# Mousa M5 Ultra 离线声学与四信号流派索引工厂

专用于 **Mac Studio M5 Ultra（256 GB）**，严格只读访问 `collection.v1.sqlite`、`library-governance.v1.sqlite` 与 `recommendations.v1.sqlite`，绝不修改 NAS 原文件、绝不触碰 DGX。

## 常用命令

```bash
# 1. 优先构建首批高价值索引（全部红心本地锚点 + 关联艺人 + 全库分层抽样含整轨 CUE，约 2,500 首）
/Volumes/LifeWeave/Developer/CommandLine/mousa-audio-venv/bin/python \
  tools/mousa-acoustic-indexer/build_index.py --limit 2500 --workers 4

# 2. 断点续扫全库（自动跳过已扫曲目，每 5,000 首原子发布一次热更新索引）
/Volumes/LifeWeave/Developer/CommandLine/mousa-audio-venv/bin/python \
  tools/mousa-acoustic-indexer/build_index.py --limit 0 --workers 4 --publish-every 5000

# 3. 将当前最新只读索引包原子同步至 M2 Max
bash tools/mousa-acoustic-indexer/sync_to_m2max.sh
```
