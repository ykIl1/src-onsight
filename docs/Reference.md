# Source Onsight 使用参考

[返回图文使用指南](../README.md)

## 迁移与更新

**从 0.1.x 迁移到 0.2.0**。扩展 ID 已改为 `source-onsight-local.source-onsight`，旧版无法直接升级。

1. 记录需要保留的书签，禁用旧版，再手动安装新版 VSIX。旧版书签不会自动迁移。
2. 将自定义设置的键名和快捷键中命令 ID 的原前缀改为 `source-onsight.`。如果在 `files.associations` 中指定了旧版汇编语言 ID，请改用 `source-onsight-asm`。
3. 如需保留工程配置，将旧版工程配置目录里的 `config.json` 复制到 `.source-onsight/config.json`。目标文件已存在时请先合并设置。索引缓存会自动重建，无需复制。
4. 核对索引范围和编译条件后，确认旧目录中没有需要保留的文件，再清理旧目录。在其他工程中，也请检查 `git status`，避免误提交本地配置和缓存。

**从 GitHub Releases 升级**。在命令面板运行“Source Onsight: 检查 GitHub 更新”。发现新稳定版后，确认来源并点击“立即升级”，按 VS Code 提示完成安装并重载窗口。GitHub Actions 打包时自动写入构建仓库。自行构建的包首次手动检查会询问仓库，也可以在用户设置的 `source-onsight.updates.repository` 填写可信的公开仓库 `owner/source-onsight`。切勿填写不可信的来源。

配置来源后，插件每 24 小时自动检查一次，可用 `source-onsight.updates.autoCheck` 关闭。下载和安装需要用户点击。只接受匹配的 Windows x64 包及 SHA-256 文件，并复核扩展 ID、版本和 VS Code 兼容性。校验文件与安装包来自同一仓库，不能代替对发布者的信任。此机制独立于 VS Code 的市场自动更新。

如果旧版提示发布页缺少安装包，而发布页已有带版本号的 VSIX，请手动安装一次。新版检查更新时优先使用与发布标签版本一致的文件，也兼容旧的固定文件名。

## 快捷键与窗口操作

| 操作 | 快捷键或入口 |
| --- | --- |
| 打开上下文与关系窗口 | Ctrl+Alt+I |
| 快速搜索工程符号 | Ctrl+Alt+T 或工具栏放大镜 |
| 浏览工程符号 | 资源管理器 → Project Symbols |
| 查找当前文件的函数、参数与局部变量 | Ctrl+Alt+O 或工具栏的文件放大镜，也可在资源管理器 → File Symbols 标题下直接输入 |
| 跳转到定义、查看引用 | F12、Shift+F12 |
| 开关光标跟随 | Ctrl+Alt+F |
| 切换当前词的多色高亮、清空高亮 | F8、Ctrl+Alt+Shift+H |
| 切换书签、添加书签、查看书签 | Ctrl+Alt+B、Ctrl+M、Ctrl+N |
| 更新工程或调整索引范围 | 在命令面板中选择“同步 Norn 符号索引”“强制重建 Norn 符号索引”或“管理 Norn 索引排除目录” |

- 停靠面板和独立窗口共用工具栏。放大镜在整个工程中搜索符号，也可在资源管理器的 Project Symbols 中搜索。文件放大镜聚焦 File Symbols 搜索框。窗口变窄时，悬停可查看快捷键，索引、弹出或停靠、设置收进“…”。
- 右键单击工具栏上的工程符号、文件符号、添加书签、查看书签或高亮按钮，选择“修改快捷键”，即可在编辑器的“键盘快捷方式”中定位对应命令。右键“高亮”还可单独修改“清除全部高亮”的快捷键。
- 上表列出默认快捷键。工具栏会在本地 `keybindings.json` 保存后更新按钮和提示。解除绑定后隐藏按键，恢复默认后重新显示。一个命令有多条自定义绑定时显示最后一条，实际生效的快捷键还取决于编辑器焦点、`when` 条件和其他命令的冲突。
- “添加书签”（`Ctrl+M`）可为当前行添加或编辑书签，也可从列表中选择已有书签跳转。“查看书签”（`Ctrl+N`）只显示已有书签。两组快捷键仅在支持的 C、C++ 和汇编源码编辑器中生效，其他位置的 `Ctrl+N` 保留原有行为。
- 在源码编辑器中将光标放在符号上或选中它，点击“高亮”或按 `F8`，再次操作可取消该符号的高亮。按 `Ctrl+Alt+Shift+H` 清除全部高亮。
- 独立窗口获得焦点时，搜索、重建索引、书签和高亮操作沿用最近的源码编辑器。整窗与单独的 Context 或 Relation 浮窗同时打开时，选择“全部停靠”可将它们一起放回底部面板。
- Context 预览通过轻量语法高亮区分 C/C++ 的 `.` 和 `->` 成员、函数、类型等。颜色随编辑器主题变化。不使用编辑器的完整语义高亮，具体颜色可能不同。
- 在关系窗口选择“调用者”“被调用”或“双向”。箭头从调用者指向被调用者，例如 `A → B → C`。第一个图形布局将同级节点竖排，第二个将同级节点横排。点击展开按钮可查看下一层。
- 两种关系图均为紧凑布局，默认层间距为 20 像素。右键勾选“显示行号”（`source-onsight.alwaysShowCallLines`）可在关系图和轮廓列表中列出各个调用或引用位置。关闭时可悬停查看位置。文件名后是否追加节点所在行由 `source-onsight.showLocations` 单独控制。
- “显示读写”（`source-onsight.showReadWrite`）控制行号旁的读、写和取址标记。开启时自动开启“显示行号”，关闭标记会保留行号。关闭“显示行号”会同时关闭标记。“显示读写次数”（`source-onsight.showReadWriteCounts`）可独立控制节点上的汇总数字。
- 上述选项以及“显示节点图标”（`source-onsight.showNodeIcons`）、“显示文件名”（`source-onsight.showNodeFileNames`）默认关闭，各个标签和独立窗口共用。图标开关控制 `ƒ`、`◆` 等符号，不影响展开和折叠按钮。
- Relation 的两种关系图和轮廓列表都用双击跳转。单击节点或行号会选中节点，Context 可见且未锁定时同步预览。独立显示的 Context 也可接收预览。两个窗格可独立锁定。支持前进、后退、弹出、停靠及最多 6 个关系标签，可按行或列排列。
- 变量引用和成员访问使用 Norn 解析 C/C++ 时记录的读、写和取址位置。数组元素赋值标记数组为写，下标变量为读。对 `memcpy`、`memset` 等常用库函数，能识别的目标缓冲区标为写。其他函数内部通过指针或引用产生的修改无法仅凭调用点确定。clangd 独有的位置会交给 Norn 按精确范围核对，未匹配的位置不计入读写统计。
- 在设置中搜索 `source-onsight.relationMaxNameLength` 可调整 Relation 符号名的显示长度。默认为 64，接受正整数。恰好 64 个字符时完整显示，更长时显示前 64 个字符和 `…`。横向图、纵向图和轮廓列表均即时生效。窄窗口可横向滚动，悬停或复制节点可获取全名。设置不改变符号匹配和跳转。
- 函数的“引用”视图展示源代码中的使用点。调用视图可沿宏和回调继续追踪，标签会提示宏名称、回调成员、函数指针或候选关系。查看宏本身时可在源文件中选中宏名。
- 搜索由 Norn 的 `si/search` 处理。试用 `udi` 或 `dma uart` 查找 `uart_dma_init`。查找普通文本可使用 VS Code 的全局搜索。
- Source Onsight 的悬停提示默认关闭，可在设置中开启 `source-onsight.hover`，修改后立即生效，不影响其他扩展的悬停。
- 部分快捷键会与 VS Code 默认命令或其他扩展冲突。可在“键盘快捷方式”中查找 `source-onsight` 修改。标准 F12 和引用命令可能合并其他已启用扩展的结果，Source Onsight 窗口先显示内置引擎结果，开启 clangd 时再按需补充。

## 符号视图

打开资源管理器，展开 **Project Symbols** 或 **File Symbols**。也可以在命令面板中输入英文视图名。多根工作区按活动文件所在的工程切换。

- **Project Symbols** 空查询时按名称或类型分页浏览，每页 200 条，列表只渲染可见行。输入 `cache init` 可同时匹配 `init_section_cache` 和 `bfd_cache_init`，也可以输入首字母或按顺序出现的字符。模糊查询按匹配度选取前 200 条，更多时显示 `200+`。用方向键选择，回车或单击跳转，Ctrl+回车或 Ctrl+单击在旁边打开。
- **File Symbols** 按类型分组。展开函数可查看参数和局部变量，再展开变量可逐个跳转到使用位置，包括同一行的多个使用点。标题下方的搜索框可直接按名称过滤（多个词、首字母或有序字符），匹配的局部变量会连同所在函数一起展开。点标题栏的放大镜或按 `Ctrl+Alt+O` 可聚焦搜索框，`Esc` 清空。将 `source-onsight.fileSymbols.showLocals` 设为 `false` 可隐藏局部变量和参数。
- **测试遮蔽**。在 `tests/scope.c` 展开 `nested` 下的两个 `x`。参数关联第 4、9 行，内层局部变量只关联第 7 行。

## 用源码仓库中的样例核对结果

在源码目录中打开 `tests` 作为独立工作区。下面的行号从 1 开始。

| 位置 | 预期结果 |
| --- | --- |
| `scope.c` 第 7 行与第 9 行的 `x` | 内层变量指向第 6 行，退出块后恢复到第 3 行参数 |
| `scope.c` 第 25 行的 `take(v)` 和 `return v` | 分别指向第 25 行和第 24 行 |
| `boot.s` 第 1 行 `start_here` | 被调用侧包含 `uart_dma_init`，普通跳转 `b done` 只算引用 |
| `scope.c` 第 27 行 `uart_dma_init` | 调用者包含 `boot.s` 的 `start_here`，调用点在第 2 行 |
| `a.c` 中的 `via_macro` 与 `via_table` | 追踪到同文件的 `hit`，标注宏 `ROUTE` 和回调成员 `run` |

## 设置索引排除规则

点击 Source Onsight 面板的齿轮，或按 `Ctrl+,` 搜索 `source-onsight.index`。在“用户”中修改全局默认值，在“工作区”或对应文件夹中修改单个工程的规则。列表可逐项增删和编辑，按当前层级的整个列表生效，不追加隐藏的默认项。清空列表会关闭该类排除，重置设置则恢复上层或默认值。保存后自动同步索引，不用重启。

- **Index: Exclude Directories**（`source-onsight.index.excludeDirectories`）可用目录名匹配。`test` 或 `**/test/**` 匹配任意层级的整个目录，不匹配 `tests`。`./test` 仅匹配工程根下的 `test`，`sdk/vendor/**` 仅匹配根下的指定路径及其子目录。默认排除 `.source-onsight`、`.norn`、`.si`、`.svn`、`.hg`、`.codegraph`、`.cursor`、`.git`、`.vscode`、`node_modules`、`build`、`out`、`dist`、`Debug`、`Release`、`AUTOPACK`、`CHECK`、`UNPACK_TPK_NLD`、`font`、`fonts`。
- **Index: Exclude File Suffixes**（`source-onsight.index.excludeFileSuffixes`）默认排除 XML 和常见字体后缀。支持 `inc`、`.inc`、`*.inc`、`.generated.c`、`*_generated.c` 等。删除排除项不会新增语言支持，但允许由 `#include` 引入的非标准后缀文件重新进入索引。
- **Index: Exclude Generated Fonts**（`source-onsight.index.excludeGeneratedFonts`）默认开启。单独过滤 `lv_font_helvetica_bold_72.c`、`font16.inc`、`foo_font.h` 等生成的字体源码，保留 `mod_gui_font_universal.c` 和 `fontawesome_helpers.c`。

规则忽略大小写，不支持任意通配符或正则表达式。“管理 Norn 索引排除目录”可选择子目录写入当前工程设置，也能移除 `.source-onsight/config.json` 中已有的排除项。原有 `include` / `exclude` 仍独立限制工程范围，修改编辑器设置不会改写该文件。

## 可选的 clangd 语义补充

**默认使用“仅 Norn”。** Norn 始终负责工程索引，独立提供符号查找、引用、调用关系和重命名。工具栏下拉框可以切换到“Norn + clangd”，悬停可查看两种模式的区别。也可以在 Source Onsight 设置中搜索 `source-onsight.clangd.enabled`。

- **开启条件。** 在受信任的本地工作区中，打开 C/C++ 文件并等待[官方 clangd 扩展](https://marketplace.visualstudio.com/items?itemName=llvm-vs-code-extensions.vscode-clangd)就绪。Source Onsight 通过[公开接口](https://github.com/clangd/vscode-clangd/blob/master/api/README.md)使用正在运行的服务。无需配置路径，不会启动或停止 clangd 进程。编译参数、后台索引和未保存文档的同步由官方扩展管理。
- **切换与确认。** 工具栏的选择只作用于当前工程文件夹。仅开启时需要确认，取消后保留原模式。关闭立即生效，不弹出确认框。VS Code 原生设置在写入后才通知扩展，因此从设置页开启时，开关会先还原，确认后再保存并生效。重置设置后若会继承上层的开启选项，同样需要确认。
- **不可用时。** 共享服务不可用或当前文件不受支持时，显示“仅 Norn”，另一个选项置灰。服务中断或重启后需手动重新开启。若原设置继承自上层，工作区会记住停用状态，保留上层设置。仅切到汇编等不支持的文件不会重置其他文件的选择。
- **开启后。** 面板先显示 Norn 结果。光标稳定后，clangd 按需补充定义、文件符号和工程搜索结果，并帮助区分重载。关系树按当前关系类型或手动展开的节点补充一层引用、调用者或被调用者。补充项有来源标记，独有项不会写回 Norn 索引。汇编和条件分支浏览仍由 Norn 提供。
- **合并规则。** 光标位于函数定义时，优先使用唯一匹配文件、名称和标识符范围的 Norn 实现。局部变量和参数保留原有绑定。若只有一条函数声明，须由 clangd 同时确认声明和实现的位置才关联已有引用和调用。无法确认所属函数的局部引用不追加。同一位置的引用或调用保留 Norn 的范围和分组。编译配置不同会影响可补充的结果。
- **其他 Norn 候选。** 达到位置上限时，优先显示与 clangd 一致的引用和补回的位置。直接调用在同一位置只有一个明确的语义目标时，其他匹配会折叠。点击关系视图上方的“展开其他 Norn 候选”可以查看和跳转到这些位置，包含原首屏被挤出的结果。clangd 未返回某个位置本身不足以判定它有误。
- **性能与限制。** 每个工程串行处理后台补充任务，取消过期请求并短期复用结果。标准定义与引用请求可复用已完成的查询。共享服务超时、后台索引未完成或结果被截断时，保留已有 Norn 结果。为限制 I/O，当外部 C 函数的实现文档已关闭时，补充定义最多只读核对 1 个不超过 1 MiB 的源文件。每次调用关系补充最多核对 64 个未打开文件，单文件不超过 1 MiB，合计不超过 8 MiB。取址或无法确认的间接调用不作为新的直接调用加入。
- **重命名。** 开启期间，Source Onsight 在 C/C++ 重命名前核对两边返回的文件、范围和替换文本。校验期间文档变化、服务中断或结果不一致会取消本次编辑。关闭后由 Norn 独立处理。其他扩展提供的操作仍由各自处理。

## C/C++ 编译上下文

- 仅 Norn 和 Norn + clangd 都会利用编译上下文。Norn 优先选择光标所在的函数实现。头文件存在多种实现时，依据当前源文件的包含关系和条件分支调整候选次序。多个源文件提供相同函数时，只有调用方属于当前构建、目标身份一致且当前构建只列出一个实现时，才按实现文件调整首选项。只调整显示顺序，不改变重命名范围。
- 若在工程外构建，可在 `source-onsight.index.compilationDatabase` 选择本地目录或 `compile_commands.json`，支持相对路径和 `${workspaceFolder}`。留空时读取已有 `clangd.arguments` 中显式指定的 `--compile-commands-dir`，否则沿用工程配置。外部数据库只用于导航排序和寻找查询位置，大小上限 64 MiB。读取配置不需要安装或启动 clangd，不会执行编译命令。切换配置或更新索引后会重新计算编译单元与头文件的对应关系。
- 引用和调用者达到面板上限时，优先显示当前构建中的使用点。原来的位置可在“展开其他 Norn 候选”中查看。多层展开或节点数量不足时优先保留原有分支。编译数据库可能不完整，入选源文件也可能含有未启用的代码分支。
- 开启语义补充后，若从头文件函数定义查询引用或调用者没有得到可用结果，面板可从实际调用点重试。每次最多核对两个源文件，优先使用已打开的文档。必要时通过 VS Code 在后台加载一个编译数据库列出的本地源文件（不超过 1 MiB），不会切换编辑器。只有共享服务在该调用点给出唯一同名、同文件、同范围的定义时才接受补充。

## 索引与边界

- 重命名前建议保存改动并等待索引完成。重命名只处理当前配置的活动代码。文档与索引不一致、同名成员或重载无法区分、存在未解析的可能引用时，命令会停止。命名空间、构造函数、无法配对的静态数据成员及无法验证全部限定名的类型暂不支持。切换编译配置后请核对其他条件分支。

- `.source-onsight/cache` 保存增量索引，`.source-onsight/config.json` 保存目录范围与条件编译配置。首次打开缓存格式不兼容的旧工程时，插件会自动重建索引。旧的 `.norn` 和 `.si` 目录会保留。建议在工程的版本控制中忽略缓存。目录规则使用相对于根目录的路径，匹配时更具体的规则优先。
- 每个工作区文件夹独立分析。工程中有互相调用的多个子目录时，请打开它们的共同根目录。日常编辑约 400 毫秒后更新内存索引，跳转和关系查询可提前触发更新。后台更新期间，无关文件中的跳转可读取上一版快照。涉及改动的查询等待新版索引发布，面板按工程和文档版本丢弃过期结果。关闭或撤销时恢复磁盘内容。存在未保存的编辑时暂停写入索引缓存。涉及编译配置或条件编译的改动，请保存后再核对。
- 文件监听与 Git 分支切换产生的路径会合并后发送。内容未变时复用已有结果。“同步”检查磁盘差异，“强制重建”绕过原缓存重新解析，并在完成前恢复未保存的编辑。更改排除目录或单文件大小上限也会同步。
- 数据库图标旁的百分比通常表示上次索引覆盖率。增量更新持续 150 毫秒后，图标外圈开始转动，短时间内连续更新会共用一次动画。悬停可查看本批涉及的文件数，扫描期间先提示正在检查文件变化。首次建库或点击图标强制重建时，百分比显示实际解析进度。
- `source-onsight.maxIndexFileSize` 默认 0，保留所有符合目录和类型规则的源码。可设为 `2097152` 跳过大于 2 MiB 的文件。超限保存会移除旧符号，文件缩小后可重新加入。`source-onsight.performanceLogging` 可记录索引更新、引用查询、关系构建和界面渲染耗时。
- C/C++ 使用 Norn 的 Tree-sitter 提取、条件编译、宏处理和跨文件链接。借鉴 Reader 的做法为每个局部声明记录起点、作用域终点和使用点。局部变量按声明 ID 区分，语言服务转换源码字节列与 VS Code UTF-16 列。此版本侧重函数参数、复合语句、循环和声明遮蔽。
- 使用 `compile_commands.json` 时，按源文件的工作目录读取宏定义与取消定义、包含目录及强制包含文件，支持常用的 `-D`、`-U`、`-I`、`-iquote`、`-isystem`、`-idirafter`、`-include` 和对应的 MSVC 选项。读取配置不会执行编译命令。共享头文件在不同翻译单元中含义不一致时，会保留多个可能结果。
- 连续编辑 16 KiB 至 10 MiB 的 C/C++ 文件时，最多为 3 个文件保留增量语法树，缓存的源文件合计上限为 10 MiB。首次编辑需建立语法树，后续可复用未改变的函数。关系图可按受影响的符号更新正向和反向引用，符号编号改变、影响范围过大等情形会重新生成整张关系表。
- 首次建库遇到复杂宏时，状态栏会显示“快速预览”。此时可以搜索和跳转，宏生成的符号和关系仍可能不全。后台完成核对后自动替换预览并刷新视图。只有最终结果可以写入关系图缓存。索引仍在构建时提交的文件变化会排队，重命名请等索引就绪。
- 工程预览的普通宏与声明宏分别使用 8192 和 131072 个替换标记作为初始额度。最终索引使用更高额度，超出时串行重试大宏。达到最终保护上限会提示结果可能不全，跳过关系图和宏展开缓存。引擎原有的展开步数、候选数量等限制仍然生效。冷启动到预览可用和完整建库是两项不同指标。
- 当工程中存在 Zephyr 风格的 `DEVICE_API` 定义时，识别直接写出的驱动类别与表名。通过可识别的只读对象访问函数指针时，按对象和字段区分回调。可变对象或来源不明的指针仍展示候选集合。具体硬件运行时会选择哪一个实现，仍取决于设备树和构建配置。
- 汇编识别 `.s`、`.S`、`.asm`、`.ASM` 的具名冒号标签、常用导出指令、直接调用与分支。支持 `SECTION_FUNC`、`SECTION_SUBSEC_FUNC`、`ENTRY` 等入口宏，入口内的局部标签仍可跳转。`.inc` 按 C 头文件处理。`bl`、`blx`、`call`、`jal` 等直接目标进入调用树，`b`、`jmp` 和条件跳转进入引用。寄存器目标和返回指令不推测实际函数。尚未完整覆盖数字局部标签、间接跳转、汇编宏及各厂商方言。
- 宏展开、函数指针与复杂 C++ 重载属于静态推断。多个候选、条件编译信息不足、模板或跨宏拼接都可能影响结果。能定位到源码的全局引用、调用和局部变量均按行列区分，包含同一行的多次调用。宏生成的符号可能只能定位到展开处。面板用符号标识重新定位移动后的定义，改名或签名变化后可能需要重新选择。类型实例视图列出按声明类型索引到的全局变量，可沿多级 typedef 查找。关系窗口向下展开宏时最多跟踪 6 层，循环会终止。

- 每版索引首次搜索时建立按字符分组的位图倒排表。查询先取候选交集，再用拼写、首字母和多词规则评分。隐藏项在截取结果之前排除，避免占用可见结果的名额。
- 目录名匹配忽略大小写，`subsys/debug` 这样的源码目录也会被默认排除。比较统计数据时请先核对索引范围。

## 维护与复测

源代码包含独立的 `engine/` Rust 工作区、`src/` 扩展宿主、`media/` 界面、`tests/` 测试与 `scripts/` 构建脚本。安装包只包含运行所需文件及许可说明。在 Windows x64 上准备 Node.js 24、Rust stable MSVC、Visual Studio C++ Build Tools 和 Windows SDK。复测需要 Python 3、PowerShell 7 和 VS Code。

```powershell
npm ci
npm run engine
npm run check
npm run compile
cargo test --locked --manifest-path engine/Cargo.toml
npm test
npm run test:host
npm run package
```

`npm run engine` 构建 Rust 后端并生成依赖许可清单。`npm test` 使用临时样例目录验证 CLI 与 LSP。宿主测试也使用独立的用户数据目录和扩展目录。可运行 `pwsh -File tests/host.ps1 -CodePath "D:\tools\VSCode\Code.exe"` 指定便携版本。调试时可在源码目录按 F5 启动扩展开发宿主。

Windows 上 `npm run compile` 同时使用系统 .NET Framework 4.x 的 `csc.exe` 和 WPF 辅助功能库构建 `bin/panel-hover.exe`。底部标签栏在 Webview 外，只有在本地编辑器处于前台、面板可见且启用自动隐藏时才需要该程序。它通过 Windows UI Automation 识别当前标签栏与按钮的边界，仅向插件发送进入或离开信号。若辅助功能不可用，面板上沿和键盘入口仍然有效。

默认宿主测试覆盖未安装官方扩展的情形。验证共享服务时，指定已有的官方扩展目录，在隔离的 VS Code 用户配置中运行以下命令。测试用的 `-ClangdPath` 只传给官方扩展，若 `clangd.exe` 在 PATH 中可省略。测试覆盖开启确认与取消、直接关闭、重载运算符、宏生成符号、引用与双向调用、未保存编辑、重命名预览，以及停服后手动重新启用。

```powershell
pwsh -File tests/host.ps1 -ClangdExtensionPath "C:\path\to\llvm-vs-code-extensions.vscode-clangd-0.6.0" -ClangdPath "C:\LLVM\bin\clangd.exe"
```

## GitHub Actions 发布

以含有 `package.json` 和 `engine/` 的 Source Onsight 目录作为 GitHub 仓库根目录。将 `.github/workflows/release.yml`、`scripts/release.py`、两个依赖锁文件及源码一起提交。无需提交 `node_modules/`、`bin/`、`dist/` 或 VSIX。发布任务使用仓库自带的 `GITHUB_TOKEN`，需要仓库策略允许写入 Contents。该流程只发布到 GitHub Releases。

- **自动发布**。推送与 `package.json` 版本一致的标签，例如 `v0.2.10`。兼容 `V0.2.10` 和 `0.2.10`。建议统一用小写 `v`，每次升级使用新版本号。
- **手动试构建**。工作流进入默认分支后，在 Actions → Build and Release Source Onsight → Run workflow 中选择分支。默认只构建和测试，可在运行结果的 Artifacts 下载文件。勾选“发布到 GitHub Releases”会为所选提交发布 `v<版本号>`。若从标签运行，则沿用该标签。
- **发布说明**。在打标签前将本版说明保存为 `releases/v0.2.10.md`（按实际版本号命名）并随源码提交。首次发布会使用该文件作为 Release 正文，缺少对应文件时由 GitHub 自动生成。
- **重跑**。已有标签指向其他提交时，工作流会停止。同一标签和提交重跑发布时会替换两个同名附件，保留已有发布说明。开启不可变发布的仓库需要发布新版本。

例如，当前版本为 `0.2.10` 且工作流已推送至远端时，可在已提交的版本上执行以下命令。

```powershell
git tag v0.2.10
git push origin v0.2.10
```

构建在 Windows x64 上运行 Rust 测试、编译引擎、运行 CLI 和 LSP 回归测试，并检查 TypeScript 和 VSIX 内容。安装包和校验文件使用 `package.json` 中的数字版本号。上述标签对应的发布文件为 `source-onsight-win32-x64-0.2.10.vsix` 和 `source-onsight-win32-x64-0.2.10.vsix.sha256`。本地打包后可执行 `python scripts/release.py verify` 复核安装包并生成校验文件。下载这两个附件后，在同一目录中按实际版本号运行以下 PowerShell 命令，输出 `True` 表示一致。

```powershell
$vsix = 'source-onsight-win32-x64-0.2.10.vsix'
$expected = (Get-Content "$vsix.sha256" -Raw).Split(' ')[0]
(Get-FileHash $vsix -Algorithm SHA256).Hash -eq $expected
```

如需通过 VS Code 自带的自动更新分发版本，需使用可控的发布者 ID 向 [Visual Studio Marketplace](https://code.visualstudio.com/api/working-with-extensions/publishing-extension) 发布兼容的新版本。当前扩展 ID 为 `source-onsight-local.source-onsight`。更改 `publisher` 或 `name` 会改变扩展 ID，已有用户需安装新 ID 对应的扩展。

## 来源与许可

| 上游 | 使用部分 | 基线提交 |
| --- | --- | --- |
| [Norn](https://github.com/humphrey0925/norn) | Rust 核心、语言服务、调用图、增量索引与符号搜索 | `d10faa9` |
| [prvlI](https://github.com/prvlI/source-insight-context-relation) | 双窗、交互、书签、多色高亮、汇编标签与指令规则 | `2f55537` |
| [SourceInsight-Reader](https://github.com/wanguo99/SourceInsight-Reader) | 词法范围与最近可见声明的绑定方法 | `0b3a450` |

本地衍生版本的修改与归属见 [NOTICE](../NOTICE)。Norn 采用 Apache-2.0，两个界面及算法来源项目采用 MIT。许可全文见 [LICENSE](https://github.com/ykIl1/src-onsight/blob/main/LICENSE) 与 `licenses/` 目录。
