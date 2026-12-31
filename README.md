# Source Onsight

在 VS Code 里读 C、C++ 和汇编代码。把光标放在函数名上，按 **`Ctrl+Alt+I`**，就能在当前文件下方看定义、查引用、追踪调用链。

[下载 Windows x64 安装包](https://github.com/ykIl1/src-onsight/releases/latest) · 需要 VS Code 1.90 或更高版本 · 默认无需安装 clangd

![双向关系图中，同级函数竖排，箭头从左侧的调用者经 uart_send 指向右侧的被调函数](./media/guide/call-graph.png)

图中，光标停在第 22 行的 `uart_send` 上。左下方的 **Context** 显示第 11 行的实现。右下方的 **Relation** 选了“双向”，左边是调用它的 `send_alarm` 和 `send_status`，右边是它调用的 `uart_write_byte` 和 `uart_flush`。

## 安装并打开面板

1. 在[发布页](https://github.com/ykIl1/src-onsight/releases/latest)的 **Assets** 下，下载文件名以 `.vsix` 结尾的安装包。
2. 在 VS Code 按 `Ctrl+Shift+P`，输入 `VSIX`，选择 **扩展: 从 VSIX 安装…**，打开刚下载的文件。
3. 选择 **文件 → 打开文件夹**，打开你信任的本地工程根目录。首次打开大工程时，等插件完成扫描。
4. 打开一个源文件，把光标放到函数名上，按 `Ctrl+Alt+I`。也可以在命令面板中搜索 **打开上下文 / 关系窗口**。

![在命令面板输入 VSIX，选择从 VSIX 安装](./media/guide/install-vsix.png)

<details>
<summary>没有现成工程？用图中的串口示例试一遍</summary>

新建一个文件夹，用 VS Code 打开它。将下面的代码保存为 `uart.c`，把光标放到第 22 行的 `uart_send` 上，按 `Ctrl+Alt+I`。在右侧的“关系”下拉框选择“双向”，就能看到上图中的调用链。无需编译或连接串口设备。

```c
#include <stdio.h>

static void uart_write_byte(char ch) {
    putchar(ch);
}

static void uart_flush(void) {
    fflush(stdout);
}

int uart_send(const char *text) {
    int sent = 0;
    while (*text) {
        uart_write_byte(*text++);
        ++sent;
    }
    uart_flush();
    return sent;
}

void send_status(void) {
    uart_send("OK\r\n");
}

void send_alarm(void) {
    uart_send("ALARM\r\n");
}

int main(void) {
    send_status();
    send_alarm();
    return 0;
}
```

</details>

## 从一行代码追到调用入口

想知道哪条调用链发出了 `ALARM`？在 **Relation** 中把“关系”切到 **调用者**，点“层级”旁的 **+** 调到 2。点击右上角的第二个布局按钮，让同级函数横排。沿左侧分支的箭头从上往下读，就能看到 `main → send_alarm → uart_send`。

![同级横排的两层调用者视图，右侧选中 send_alarm 的第 26 行，左侧预览发送 ALARM 的代码](./media/guide/callers.png)

1. **单击** `send_alarm` 下的 `Line 26`。左侧会预览发送 `ALARM` 的那一行，编辑器仍停在原处。
2. 点击 **Relation** 标题栏的锁，固定这张图。**双击** `Line 26` 跳到调用位置，再双击同一分支的 `Line 31`，就能看到 `main` 从哪里调用了 `send_alarm`。
3. 再点一次锁，恢复光标跟随。想看函数内部调用了谁，选 **被调用**。想找所有使用位置，选 **引用**。

## 快速找到函数和变量

### 在整个工程中找函数

按 **`Ctrl+Alt+T`** 或点击工具栏的 **工程符号**。输入函数名的一部分，例如 `uart`，用方向键选中结果，按回车跳转。

![工程符号搜索结果列出 uart_send、uart_flush 和 uart_write_byte 的文件名及行号](./media/guide/project-search.png)

### 在当前文件中找变量

按 **`Ctrl+Alt+O`** 或点击 **文件符号**。输入变量名 `sent`，在 **File Symbols** 里展开函数和变量，单击某一行就能跳过去。图中 `sent` 在第 12 行定义，第 15 行累加，第 18 行返回。把光标放在 `sent` 上按 `F8`，就能像图中一样高亮它。

![File Symbols 展开 sent 后列出两处使用位置，右侧源码中对应位置已高亮](./media/guide/file-symbols.png)

### 区分变量的读和写

把光标放在 `sent` 上，在 **Relation** 中选择 **引用（所有使用）**，右键单击节点，勾选 **显示读写次数**。第 15 行的 `++sent` 更新变量，第 18 行的 `return sent` 只取值，所以 `uart_send` 节点显示“读1 写1”。

![关闭 Context 后，sent 的引用图将第 15 行标为写、第 18 行标为读，底部提示单击跳转](./media/guide/read-write.png)

像图中这样关闭 **Context** 后，单击 `Line 15` 或 `Line 18` 就能跳到对应的源码行。

## 常用快捷键

| 想做什么 | 默认快捷键 |
| --- | --- |
| 打开上下文和关系面板 | `Ctrl+Alt+I` |
| 搜索整个工程 / 当前文件 | `Ctrl+Alt+T` / `Ctrl+Alt+O` |
| 跳到定义 / 查看引用 | `F12` / `Shift+F12` |
| 暂停或恢复光标跟随 | `Ctrl+Alt+F` |
| 高亮光标下的词，再按一次取消 | `F8` |
| 清除所有高亮 | `Ctrl+Alt+Shift+H` |
| 给当前行添加或删除书签 | `Ctrl+Alt+B` |
| 查看书签并跳回之前读到的位置 | `Ctrl+N`（在支持的源码编辑器中） |

快捷键有冲突时，在 VS Code 的“键盘快捷方式”中搜索 `source-onsight`，即可更改绑定。

## 常见问题

**怎样给代码和关系图留出更多空间？**

在底部面板的标签栏上右键，选择 **对齐面板 → 两端对齐**（Align Panel → Justify），面板就能横跨两侧边栏下方。这个布局由编辑器管理，终端等其他底部标签也会一起变宽。

Context 有多个视图时，可在标题栏切换定义、声明和类型。Relation 顶部可选择关系和调整层级。第一个布局按钮让同级节点竖排，调用链从左向右展开。第二个让同级节点横排，调用链从上向下展开。第三个切换到轮廓列表。底部可切换标签、排列视图或最大化当前视图。

关系节点底部默认显示所在文件名。右键单击任意节点，取消勾选 **显示文件名** 可以隐藏所有节点的文件名，再次勾选即可恢复。开启 `source-onsight.showLocations` 可在文件名后追加行号。

跨文件调用的来源始终保留。例如，若 `boot.s` 调用了定义在 `scope.c` 的函数，被调用节点底部默认显示 `scope.c`，调用行单独标出 `boot.s`。Context 打开时，单击预览，双击跳转。**关闭 Context 后，单击节点或行号即可跳转**。点击节点优先定位首个调用或引用位置，点击行号定位该处。

Norn 根据 C/C++ 语法树逐处标明变量和字段的「读」「写」或「取址」。复合赋值和自增、自减各计一次写，取址和无法判断的引用不计入读写次数。统计默认隐藏，右键单击任意节点，勾选 **显示读写次数** 即可查看「读10 写1」这样的统计。再次单击可关闭，所有关系视图共用这一设置。

Source Onsight 的工具栏默认固定。点击面板右上角 **「…」旁的图钉**，可自动隐藏顶部工具栏、两个窗格的标题栏和 Relation 底部标签栏。再次点击图钉恢复常显。此设置（`source-onsight.autoHideToolbar`）会保留，不影响弹出的独立窗口。

将鼠标停在面板上沿或 Relation 下沿的短横线处即可展开工具栏，也可以用 `Tab` 聚焦控件。在 Windows 本地窗口中，选中 Source Onsight 后，还可以悬停在**底部标签与图钉之间的空白处**。

**需要打开 clangd 吗？**

日常阅读保留默认的“仅 Norn”即可。如果 C++ 中有多个同名函数，或者跨文件调用没找全，可以使用 **Norn + clangd**。面板先显示原有结果，再补充定义、引用和调用关系。

这个选项只复用[官方 clangd 扩展](https://marketplace.visualstudio.com/items?itemName=llvm-vs-code-extensions.vscode-clangd)已有的服务。选项灰色时，先在受信任的工程中打开 C/C++ 文件，等官方扩展就绪后手动选择并确认。切回“仅 Norn”立即生效。

**找不到工程里的函数怎么办？**

确认打开的是包含相关源码的工程根目录。编辑、保存或切换分支后，插件会自动增量更新索引。更新超过 150 毫秒时，面板右上角的**数据库图标**外圈会转动，百分比保留上次的索引覆盖率。把鼠标悬停在图标上，可以查看本次涉及的文件数。

更新完成后如果仍显示旧结果，点击**数据库图标**可强制重建当前工程的索引，此时百分比显示重建进度。大工程重建耗时较长。如果只缺少某个目录下的函数，点击面板齿轮，检查该目录是否被排除。

**怎么升级或重新打开这份说明？**

按 `Ctrl+Shift+P`，搜索 **Source Onsight: 检查 GitHub 更新** 或 **Source Onsight: 打开使用说明**。

---

[进阶设置、旧版迁移与开发说明](./docs/Reference.md) · [测试报告](https://github.com/ykIl1/src-onsight/blob/main/docs/Onsight-Test-Report-v0.2.3-to-v0.2.4.md) · [项目来源](./NOTICE) · [许可](https://github.com/ykIl1/src-onsight/blob/main/LICENSE)
