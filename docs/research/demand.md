## 部署架构

原生适合远程部署，有明确的service端和client端；主服务和AI agent都以service部署；

client端支持：web、desktop（mac + win），一定程度上支持手机。优先做web。

## UI

主体类似vscode/theia/monica的模式。
需要有panel层，至少有：editor git agent-chat terminal 浏览器。都在Panel级别并列，避免窗口无限切分。同一类别暂定只有1个实例。
Panel之间有沟通互联的能力。

## AI 架构

使用pi作为ai agent的底层。

## 高级交互能力

良好的editor与chat之间沟通的交互能力：
    例如：在ai生成的md上进行批注，选择定点修改、立刻修改、或一次性让ai回复和修改；
    例如：让ai在md上进行批注而不是直接修改；
    例如：可以非常方便的看到AI改了哪些，并且方便对change进行引用；
    等等。

良好的md编辑和展示，要所见即所得和编码化编辑和ai编辑很好的互相兼容。

良好的agent和terminal交互，ai的bash执行要人可见，有良好的、自动的日志管理和资源监测，可以让人实时看到运行情况；回调式通知，不要让agent隔60秒来看一下日志；支持定义一些关键字发送通知给AI、或者人通过terminal的交互功能发送消息给AI（例如stop并编辑消息给agent）。

## 未来展望

一些未来可能的功能，基于webview和已有的AI架构高级交互能力实现。

未来能够良好支持skill或工作流可视化。
未来支持相对原生的项目管理工具，并良好的结合ai。

