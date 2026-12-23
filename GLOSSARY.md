# Hermes 与 DeepSeek Harness 的领域概念

适配器将 Hermes Android 的项目、目录选择和聊天会话映射到 DeepSeek Harness（DSH）的现有领域模型。

## Language

**DSH Profile**

一个独立的 DSH 运行配置及其管理的数据范围。对接时对应一个 Hermes Profile。

**Hermes Agent（Profile）**

App 中可选择的聊天对象，属于某个 Hermes 服务实例。一个 Agent 下可以有多个 **Hermes Project** 和聊天会话。

**Hermes Project**

用于组织会话、目录、Git 仓库及工作树的命名项目。原生项目可以包含多个目录，并指定主目录。

**Hermes Workspace**

聊天使用的工作位置，用户可以选择项目、普通目录或 Home Folder。会话的 **CWD** 表示实际工作目录。

**DSH Workspace**

DSH 注册的命名工作区，具有工作区身份、目录及所归属的会话。在本对接模型中，一个 DSH Workspace 对应一个 **Hermes Project**，其目录也是该项目的主工作位置。

**CWD（当前工作目录）**

某次聊天会话实际使用的文件系统目录。项目的主目录可作为会话初始工作目录。

**Home 分组**

Hermes 首页中用于显示未匹配任何 **Hermes Project** 的会话的默认分组。
