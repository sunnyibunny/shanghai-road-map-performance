# 上海区域快照

交付包保留 `shanghai-260101.osm.pbf`。来源是 Geofabrik 上海区域的固定日期文件。下载日期为北京时间 2026-12-07，PBF 记录的 OSM 复制截止时间为 2026-01-01 21:21:30 UTC。下载地址、SHA-256、供应方 MD5 和许可见 [snapshot.json](snapshot.json)。若 PBF 缺失，`scripts/prepare.py` 会从固定地址下载并验证哈希。Geofabrik 发布目录包含日期文件及当前区域范围。[Geofabrik 上海发布页](https://download.geofabrik.de/asia/china/shanghai/)

使用供应方上海区域提取范围，未单独做上海市行政边界几何裁切。PBF 头范围为西 120.8470340、南 30.6390950、东 123.6790270、北 31.8845550，实际纳入道路几何外包框是 [120.8523589, 30.6592375, 122.0905931, 31.8983209]，包含位于提取区边缘的整条 OSM way。地图中的“上海路网”指该研究数据集。

道路数据 © OpenStreetMap contributors，依据 ODbL 1.0 提供。PBF、生成的 GeoJSON 和 MVT 均按此署名和许可发布。地图显示署名链接。[OpenStreetMap 版权与许可](https://www.openstreetmap.org/copyright)
