# 限制

## 原生库

浏览器模拟器（`createSimulator`）会拒绝包含 `lib/` 的 APK。底层 Node 引擎带有多架构 `.so` 解释器（`armeabi-v7a`、`arm64-v8a`、`x86`、`x86_64`）与 JNI 支持，供命令行工具与测试使用，但原生指令覆盖仍然有限。Node 下原生代码的 OpenGL ES 1.x 调用由软件光栅器（`src/native/gles.js`）绘制，带颜色/深度缓冲、纹理与 `presentTo(canvas)`；浏览器端继续使用 WebGL。详见[原生运行器](../api/native.md)。

## 体积

APK 默认不限制大小；仍受浏览器可用内存约束。

## Framework 覆盖

Framework 只是 Android 的一部分。应用调用未实现的类或方法时，会以日志形式报错，应用可能失败或跳过部分界面。

触及大量系统服务的大型应用经常在 `onStart` 阶段停下。中小型工具类应用通常能跑通。

## 跨应用 Intent

`startActivity` 只解析应用内部的 Activity。启动其他应用会抛 `ActivityNotFoundException`。

## 渲染

演示页面按 360×640 渲染。其他尺寸通过 `device` 选项指定。
