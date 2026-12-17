# Limitations

## Native libraries

The browser simulator supports APKs with `lib/` libraries: the multi-architecture `.so` interpreter (`armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64`) with JNI support runs the library in JavaScript, but coverage of native instructions is still limited and slow compared to a device. OpenGL ES 1.x calls from native code are rasterized by a software renderer in Node (`src/native/gles.js`); in the browser they go through WebGL. See [Native runtime](../api/native.md).

## Size

APKs are unlimited by default; practical limits come from available browser memory.

## Framework coverage

The framework is a subset. When an app calls into an unimplemented class or method, the call surfaces as a log error and the app may fail or skip part of its UI.

Large apps that touch many system services often stop during `onStart`. Smaller utility apps tend to work.

## Cross-app intents

`startActivity` resolves activities inside the same app. Launching another app throws `ActivityNotFoundException`.

## Rendering

The demo renders at 360×640. Other sizes work through the `device` options.
