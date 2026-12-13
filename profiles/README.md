# 城市配置与本地导入

内置配置是 `shanghai` 与 `hong-kong`。以小写字母、数字和连字符创建一个新的 `profiles/<id>/`，复制其中一套 JSON 结构，再替换城市、快照和场景。CLI 在预检时验证标识、引用路径、场景坐标、缩放、动线和快照字段。网页从同一个本地配置目录读取城市与路线。

- `city.json` 保存 `id`、`label`、`schema_version`、`snapshot`、`scenes`、`coverage`、`style`、`tiles`。路径相对项目根目录。范围按西、南、东、北，经纬度为 WGS84。`style` 和 `tiles` 可引用项目默认道路样式及编码规则。
- 快照清单保存本地文件名、可选的固定 HTTPS 下载地址、复制时间、许可、署名与 SHA-256。预先将 PBF 放在快照清单旁；文件缺失且提供固定地址时，复现时下载并比对校验值。输入应为具备相容道路与背景标签的 OSM 区域。
- 场景配置定义视图的经纬度、缩放、动画时长及期望出现的主题。可选 `landmarks` 用于锁定渲染后的名称，`anchors` 用于锁定实际 OSM 几何标识。路线上至少有起点和终点。浏览器和跑批使用同一份配置。
- 从该城市的一轮快速验证开始。检查四组截图、可见道路 ID、背景主题与实际标签后再做正式测量。缩放和标注密度跨城市可能不同，按城市内基线解释。

香港使用 Geofabrik 2026-01-01 的香港区域快照，与上海快照的复制截止时间相同。研究区口径沿用供应方区域提取，行政边界以提取和渲染规则为准。快照内含香港区域及供应方提取所带的邻近几何。兼容性已实测上海与香港两份配置。[Geofabrik 香港数据](https://download.geofabrik.de/asia/china/hong-kong/) · [香港快照清单](hong-kong/snapshot.json) · [OSM 许可](https://www.openstreetmap.org/copyright)
