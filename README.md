# 上海路网 Web 地图性能优化

本目录包含源代码、依赖与环境清单、复现实验所需输入、预处理数据，以及经过整理的实验结果和验证证据。

## 环境要求与可选预安装

建议环境：Windows 10/11、Node.js 24（含 npm）、Python 3.12+、Google Chrome。实验会启动本地服务并通过 Chrome/Playwright 测量；需要至少 512 MiB 可用磁盘空间，正式运行还需要足够空间保存截图和原始结果。依赖版本分别由 `package-lock.json`、`requirements.txt` 和 `requirements-style-verification.txt` 锁定。

双击启动器和 `npm run reproduce` 会自动检查/安装项目依赖。若希望手动提前安装（例如公司网络需要代理），在项目根目录打开 PowerShell：

```powershell
npm ci
py -3.12 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
python -m pip install -r requirements.txt
python -m pip install -r requirements-style-verification.txt
```

如 Chrome 安装在非默认位置，先设置可执行文件路径：

```powershell
$env:CHROME_PATH = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
```

正式工作流会检查 Chrome、Node、Python、输入 PBF 与字体校验值；缺少 Python 环境时会尝试创建 `.venv` 并安装基础依赖，缺少或变化的 Node 依赖会按锁文件执行 `npm ci`。预置的上海中间数据可供验证和启动地图使用；综合正式运行会根据固定输入校验/重建工作用缓存，并生成新的测量结果。

## 在 Windows 上复现

### 一键入口

**Windows 双击启动。** 将项目 ZIP 完整解压，进入同时含有 `package.json`、`scripts/` 的项目根目录，双击 `reproduce-shanghai.cmd`。它会为上海 `central` 路线运行一轮、四种配置的 smoke 快速验证；成功后用默认浏览器打开**本次新批次**的 HTML 报告。每次运行使用新的批次名，既有报告和实验结果会保留。运行时不要关闭弹出的命令窗口；失败时窗口会显示错误和批次路径，可从该批次的 `workflow.log` 查看执行记录。首次运行会按需准备锁定依赖、Python 环境和地图制品，因此需要网络及至少 512 MiB 可用磁盘空间。

如果出现 `Missing script: "reproduce"`，通常是从 ZIP 预览中直接运行，或启动器不在项目根目录。请右击 ZIP，选择“全部解压”，再进入含 `package.json` 和 `scripts/` 的解压目录运行。

### 命令行完整复现

在项目根目录打开 PowerShell。准备 Node.js 24（含 npm）、Python 3.12+ 和稳定版 Chrome。若 Python 或 Chrome 不在自动检测的位置，在当前 PowerShell 窗口设置实际可执行文件路径：

```powershell
$env:SHANGHAI_PYTHON = 'C:\Path\To\python.exe'
$env:CHROME_PATH = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
```

`SHANGHAI_PYTHON` 和 `CHROME_PATH` 只需在相应程序不在默认位置时设置。以下命令会按批次自动安装/检查依赖、创建虚拟环境、校验输入并生成所需制品：

```powershell
# 上海一轮 smoke 快速验证
npm run reproduce -- --city shanghai --mode smoke

# 上海 central 路线正式测量，10 个有效轮次
npm run reproduce -- --city shanghai --mode formal --rounds 10 --route central

# 上海 smoke + 旧版回归对照（regression 选项当前只支持上海）
npm run reproduce -- --city shanghai --mode smoke --regression

# 启动可在网页中查看和选择城市/路线的实验台
npm run workbench
```

普通 `reproduce` 批次报告和证据写入 `results/workbench/<city>/<run-id>/`。命令会打印本次目录；完整执行日志为该目录下的 `workflow.log`，报告为 `report.html`。需要包含项目级核验、Z3 样式证明、浏览器回归和实验台交互验证时，使用上文的 `npm run comprehensive`；它会生成 `results/suites/<run-id>/report.html` 和 `workflow.log`。

### 切换城市

命令行用 `--city` 选择随包配置的城市 ID。当前可用 `shanghai` 与 `hong-kong`：

```powershell
# 香港 central 路线，先跑一轮 smoke
npm run reproduce -- --city hong-kong --mode smoke --route central

# 香港 central 路线，正式跑 10 轮
npm run reproduce -- --city hong-kong --mode formal --rounds 10 --route central --run-id hong-kong-central-formal-01

# 香港另一条路线
npm run reproduce -- --city hong-kong --mode smoke --route offroute

# 上海可用 central、outer、offroute
npm run reproduce -- --city shanghai --mode smoke --route outer
```

香港目前提供 `central`、`offroute` 两条路线；上海提供 `central`、`outer`、`offroute`。每个城市使用自己的场景配置、输入 PBF、输出目录和缓存，结果分别落在 `results/workbench/hong-kong/` 或 `results/workbench/shanghai/`。随包已包含两地快照；脚本会校验 SHA-256，只有输入缺失时才尝试按快照清单下载。

也可运行 `npm run workbench` 打开网页实验台：在“城市”下拉框选择下一次运行的城市，再选该城市支持的路线和 smoke/formal 模式并启动；“结果城市”下拉框用于筛选已有批次。该网页入口支持上海和香港。`npm run comprehensive` 当前固定使用上海 `central`，不接受城市切换参数；要对香港运行完整性能测量和项目级核验，请分别执行：

```powershell
npm run reproduce -- --city hong-kong --mode formal --rounds 10 --route central
npm run verify:project -- results/workbench/hong-kong/<run-id>
```

## 一键自动化完整运行

### 正式实验

```powershell
npm run comprehensive -- --mode formal --rounds 10 --route central
```

脚本按顺序执行并在控制台实时输出每一步的 stdout/stderr：

1. **性能实验**：自动预检环境、校验数据，必要时准备道路及底图制品；运行上海 central 路线的四组对照，默认 10 个有效轮次。
2. **项目级核验**：检查共享工作流状态迁移模型、道路瓦片 ID/类别/计数/哈希，以及该正式批次的原始观测、统计和证据路径。
3. **样式形式化与画面回归**：安装 Z3 依赖，求解比较 split/merged 道路样式规则，并用浏览器检查画面及道路 ID 回归。
4. **实验台集成检查**：在浏览器中检查历史结果页、键盘焦点、跨域请求拦截、重复运行保护、smoke 运行、取消和离线报告。
5. **综合报告**：记录每步状态及退出码，生成 HTML 综合报告和完整流程日志；任何必要步骤失败时批次状态为 `failed`，命令以非零退出码结束。

完整流程耗时取决于硬件、缓存和 Chrome 环境。集成检查会额外运行一轮 smoke 并触发一次取消场景。该综合入口覆盖上海 central 路线和上述检查，不会自动运行字体、GPU、缓存策略等所有专项实验。

### 快速 smoke 检查

用于先检查环境和流程，结果只有一轮，不应用作正式性能结论：

```powershell
npm run comprehensive -- --mode smoke --route central
```

### 参数与可复现批次名

```powershell
npm run comprehensive -- --mode formal --rounds 10 --route central --run-id shanghai-central-formal-01
```

- `--mode formal|smoke`：正式测量或快速流程检查；默认 `formal`。
- `--rounds N`：正式有效轮数；默认 10。Smoke 固定为 1 轮。
- `--route central`：场景路线；默认 `central`。
- `--run-id SLUG`：指定批次名，便于重现和引用；名称必须未被使用。省略时自动生成唯一名称。

### 运行结果在哪里

每次综合运行生成 `results/suites/<run-id>/`：

- `report.html`：自动生成的综合报告，包含性能中位数及四分位数、检查状态、环境信息和证据链接。
- `workflow.log`：综合编排中各子步骤完整的 stdout/stderr 输出。
- `suite-manifest.json`：参数、每步状态/退出码、开始/结束时间和证据路径。
- `workbench-verification/`：实验台集成验证的 JSON 与截图。

主要性能报告、逐条原始测量、重试/失败记录及统计 JSON 在 `results/workbench/shanghai/<run-id>/`。Z3 与视觉回归证据在 `results/style-verification/`，项目级 assurance 结果在 `results/project-verification/`。建议打开综合报告 HTML，并保留对应的全部批次目录作为实验归档。`results/suites/<run-id>/workflow.log` 是查看完整自动执行输出的首选文件。

## 单项运行入口

这些入口用于独立复核或补充专项实验：

```powershell
# 单独运行性能测量；参数格式与综合命令相同
npm run reproduce -- --city shanghai --mode formal --rounds 10 --route central

# 对已有正式测量批次做项目级核验
npm run verify:project -- results/workbench/shanghai/<run-id>

# 道路样式 Z3 证明与浏览器视觉/道路 ID 回归（需先生成上海制品）
npm run verify:styles -- my-style-check-01

# 实验台端到端交互、取消和离线报告检查（需要 Chrome 和 results/workbench/shanghai/historical-c1/statistics.json）
npm run verify:workbench -- results/workbench/verification
```

`npm run comprehensive` 是本仓库提供的端到端自动化入口；`bench/` 中还保留专项构建、测量和分析脚本，需按各脚本参数单独调用，不会默认全部执行。形式化验证范围、检查性质和证明边界见 [`docs/43-project-assurance.md`](docs/43-project-assurance.md)。

### 按任务选择运行脚本

| 任务 | 入口脚本/命令 | 作用与结果 |
| --- | --- | --- |
| 一键快速检查 | 双击 `reproduce-shanghai.cmd` | 执行单轮 smoke 性能测量并打开该轮 HTML 报告；它不是完整验证套件。 |
| 完整自动运行 | `npm run comprehensive -- ...` → `scripts/comprehensive.mjs` | 依次测量、项目核验、Z3/视觉检查、工作台集成检查并生成综合报告；优先使用此入口。 |
| 性能测量 | `npm run reproduce -- ...` → `scripts/reproduce.mjs` | 自动环境预检、数据制备和四组性能对照，结果写入 `results/workbench/<city>/<run-id>/`。支持 `--city shanghai|hong-kong`、`--mode smoke|formal`、`--route <路线>`、`--rounds 1..30`、`--run-id <slug>`。 |
| 项目级形式化/一致性核验 | `npm run verify:project -- <批次目录>` → `bench/verify-project-assurance.mjs` | 穷举共享状态机模型并核验指定批次、原始数据、统计和地图瓦片。 |
| 样式规则及浏览器回归 | `npm run verify:styles -- <新结果标签>` → `bench/verify-styles.mjs` | 调用 `bench/verify-style-rules.py` 中的 Z3 求解器，并执行像素/道路 ID 回归；需要生成好的上海瓦片、Chrome 和 Python Z3 依赖。 |
| 网页实验台集成 | `npm run verify:workbench -- <结果目录>` → `scripts/verify-workbench.mjs` | 检查工作台页面、运行/取消流程、离线报告和浏览器行为；综合入口会自动准备历史页数据后调用。 |
| 原始路网预处理 | `python scripts/prepare.py` | 从 `profiles/<city>/` 指向的 OSM PBF 提取道路 GeoJSON，写入 `generated/`；常规运行会由 `reproduce` 自动调用。 |
| 道路/底图瓦片构建 | `node scripts/tiles.mjs`、`python scripts/prepare-basemap.py`、`node scripts/basemap-tiles.mjs` | 构建道路矢量瓦片、背景要素和底图瓦片；正常复现实验会自动执行，不需手动逐步运行。 |
| 旧版单页基准测量 | `npm run bench -- <mode> [轮数] [新标签] [software|hardware] [split|merged]` → `bench/run.mjs` | 运行低层单页基准采样；测量条件需先由实验者准备，与新的 `reproduce` 综合工作流分开归档。 |
| 独立统计汇总 | `npm run summary -- <runs.jsonl> <输出目录>` → `bench/summary.mjs` | 对指定的 JSONL 原始测量重算汇总。 |
| 本地地图服务/实验台 | `npm run start` / `npm run workbench` | 分别启动本地地图服务和网页实验台；需先有 `generated/` 制品（运行过 `reproduce` 后具备），再访问脚本打印出的本地地址。 |

`bench/` 还保留不同研究问题的专项实验入口：

- 全地图路线及端到端绘制：`bench/full-map.mjs`，参数为 `pilot|formal|trace|smoke <新标签> central|outer|offroute [轮数]`；单独使用前需先启动本地地图服务并准备对应数据。
- GPU/软硬件对照：`bench/gpu.mjs`，参数为 `check|pilot|formal|trace|smoke <新标签> [轮数]`。
- 字体加载/调度：`bench/font-experiment.mjs`，参数为 `<新目录> central|outer|offroute <轮数> limited|loopback [fonts|schedule] [overview暂停毫秒]`。
- 优化方案复测：`bench/followup.mjs`，参数为 `A|B|C|expression|integration pilot|formal|trace <新标签> [路线] [轮数] [DPR] [selection.json]`。
- 交互帧与缓存专项：`bench/priority-interaction.mjs`；实验类型为 `frames|trace|fill-screen|fill-raster|fill-trim|halo-screen|halo-combined|cache`，完整参数格式请看脚本顶部的 Usage 提示。
- 分析与报告：`bench/summary.mjs`、`bench/full-map-summary.mjs`、`bench/followup-summary.mjs`、`bench/gpu-summary.mjs`、`bench/font-gpu-summary.mjs` 等对已生成批次做统计；`bench/*-summary.mjs` 是分析入口，不会重新采样。基准测量原始参数语法见 `bench/run.mjs` 顶部 Usage：`pilot|formal|check|regression [轮数] [新标签] [软件/硬件] [split/merged]`。



### 目录结构详解

```text
github-ready/
├─ scripts/                 实验主流程、数据预处理、服务端、工作台及状态机
├─ bench/                   性能测量、专项实验、统计分析和验证脚本
├─ web/                     地图页面、样式、路线配置和前端模块
├─ profiles/                上海/香港城市配置、场景路线与输入数据快照清单
├─ data/                    上海原始 OSM PBF、字体、SHA-256 与许可/署名信息
├─ artifacts/intermediate/  固定输入对应的预处理道路/背景 GeoJSON 与瓦片缓存
├─ results/                 精选正式原始测量、统计、诊断图、验证输出和输入元数据
├─ docs/                    自动化验证范围、方法与证明限制
├─ report/                  留空，供你放入最终研究报告
├─ package.json             npm 命令入口和直接依赖
├─ package-lock.json        锁定 Node.js 依赖版本
├─ requirements*.txt        Python、Z3 与字体实验依赖版本清单
└─ reproduce-shanghai.cmd   Windows 双击式单轮 smoke 启动器
```

`generated/` 是运行时缓存目录，由 `.gitignore` 排除；可从原始 PBF 重建。`artifacts/intermediate/` 是随包提供的、可审计的预生成输入快照。`results/` 是已完成实验的证据归档，新的运行会继续写入该目录。`data/` 放上海原始 PBF；香港原始 PBF 位于 `profiles/hong-kong/`，相应许可和快照哈希记录在各自 README/`snapshot.json`。



## 数据与许可

地图数据来自 OpenStreetMap 贡献者，使用 ODbL 许可；字体及数据源说明见 `data/` 内的许可/归属文件和 `data/basemap.md`。
