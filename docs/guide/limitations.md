# Limitations

## Native libraries

The browser simulator (`createSimulator`) rejects APKs with files under `lib/`. The underlying Node engine has a multi-architecture `.so` interpreter (`armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64`) with JNI support for CLI tools and tests; coverage of native instructions is still limited. OpenGL ES 1.x calls from native code are rasterized by a software renderer in Node (`src/native/gles.js`) with color/depth buffers, textures and `presentTo(canvas)`; the browser continues to use WebGL. See [Native runtime](../api/native.md).

## Size

APKs are unlimited by default; practical limits come from available browser memory.

## Framework coverage

The framework is a subset. When an app calls into an unimplemented class or method, the call surfaces as a log error and the app may fail or skip part of its UI.

Large apps that touch many system services often stop during `onStart`. Smaller utility apps tend to work.

## Cross-app intents

`startActivity` resolves activities inside the same app. Launching another app throws `ActivityNotFoundException`.

## Rendering

The demo renders at 360×640. Other sizes work through the `device` options.
