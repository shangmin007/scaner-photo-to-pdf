# 扫描器（Photo to PDF）

一款安卓手机应用：拍照或从相册导入图片，自动生成 PDF。面向文档扫描场景，支持连续拍照、自动识别文档边缘并裁剪拉直、自动去阴影/光照校正，生成后可在应用内预览、保存或分享到微信等第三方应用。

- 当前版本：**v1.6**（versionCode 7）
- 包名：`com.photo2pdf.app`
- 技术栈：Capacitor 5（Android WebView）+ jsPDF + OpenCV.js + pdf.js + 自定义 Android 插件

## 功能特性

- **拍照生成 / 相册导入**：两种图片来源，多张图片合成一个 PDF
- **连续扫描**：点一次进入取景界面，可连拍多张，点「结束拍照」才返回，过程中不退出
- **变焦与对焦**：应用内相机提供 1~5× 变焦条、双指捏合缩放、点击对焦
- **自动识别裁剪**：拍照后自动识别文档四角、透视拉直、去除背景（基于 OpenCV.js）
- **自动去阴影增强**：逐通道光照归一化 + 去偏色，消除拍摄阴影与偏黄，纸面均匀洁白；设置中可开关
- **内置 PDF 预览**：生成后直接在应用内用 pdf.js 渲染查看，不依赖系统阅读器
- **分享发送**：通过 Android FileProvider 调用系统分享，可发送到微信、QQ 等
- **选择保存位置**：通过 Storage Access Framework（ACTION_CREATE_DOCUMENT）让用户自选目录保存
- **全中文界面**

## 项目结构

```
.
├── index.html                 # 应用主页面（含相机、编辑器、PDF 预览等 UI）
├── css/style.css              # 样式
├── js/app.js                  # 核心逻辑（相机、裁剪、增强、PDF 生成与预览）
├── lib/                       # 本地依赖库
│   ├── jspdf.umd.min.js       #   PDF 生成
│   ├── opencv.js              #   文档边缘识别（内嵌 wasm，约 9.8MB）
│   └── pdfjs/                 #   PDF 预览渲染
├── icons/                     # PWA / 应用图标
├── manifest.webmanifest       # PWA manifest
├── sw.js                      # Service Worker 缓存
├── www/                       # Capacitor webDir（与根目录 web 资源同步）
├── android/                   # Capacitor Android 工程
│   └── app/src/main/java/.../plugins/PdfSaverPlugin.java  # 保存/打开/分享 PDF 的原生插件
├── capacitor.config.json
└── package.json
```

> 关键：**根目录的 web 资源（index.html / css / js / lib / sw.js / manifest）与 `www/` 以及
> `android/app/src/main/assets/public/` 三处内容需要保持一致**。修改后需同步这三处再构建。

## 本地构建

本项目使用 Capacitor，web 资源在 `www/`，Android 工程在 `android/`。

```bash
npm install
npx cap sync android       # 把 www/ 同步到 Android assets（等价于手动复制三处资源）
cd android
./gradlew assembleDebug    # 产出 app/build/outputs/apk/debug/app-debug.apk
```

构建需要 JDK 17 与 Android SDK（platform 33、build-tools 33.0.2 / 30.0.3）。
打包好的 APK 可直接覆盖安装到手机，无需卸载旧版。

## 版本记录

| 版本 | versionCode | 主要变更 |
| ---- | ----------- | -------- |
| v1.0 | 1 | 拍照/导入图片转 PDF、自选保存位置、多图合成 |
| v1.1 | 2 | 全中文界面、连续拍照、查看与分享 PDF |
| v1.2 | 3 | 图片裁剪去背景、自动识别优化、内置 PDF 预览 |
| v1.3 | 4 | 拍照后自动识别裁剪、内置 PDF 预览修复 |
| v1.4 | 5 | 拍照清晰度提升、变焦（曾短暂改回系统相机） |
| v1.5 | 6 | 默认改用应用内连续相机，免来源选择弹窗 |
| v1.6 | 7 | 拍照后自动去阴影/光照校正，设置开关 |

## 许可

仅供个人学习与使用。
