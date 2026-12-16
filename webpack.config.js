import path from 'node:path';
import { fileURLToPath } from 'node:url';
import webpack from 'webpack';
import TerserPlugin from 'terser-webpack-plugin';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const isProd = process.env.NODE_ENV !== 'development';

const debugFlags = [
  'DBG_CAST', 'DBG_INV', 'CAS_DBG', 'FV_DBG', 'DBG_GLP',
  'DBG_NPE', 'DBG_EXC', 'DBG_MISSING', 'DBG_INVSTATS', 'NO_THEME_APPLY',
];
const defines = {
  'process.env.NODE_ENV': JSON.stringify(isProd ? 'production' : 'development'),
};
for (const flag of debugFlags) {
  defines[`process.env.${flag}`] = JSON.stringify(false);
}

export default {
  mode: isProd ? 'production' : 'development',
  entry: {
    // 核心引擎：dex/axml/arsc 解析器、VM、Xposed 拦截层
    apk: { import: './src/entries/apk.js' },
    // Java/Android 宿主类模拟 + ApkSimulator，依赖核心引擎
    'android-framework': { import: './src/entries/android-framework.js', dependOn: 'apk' },
  },
  output: {
    path: path.resolve(__dirname, 'dist'),
    filename: '[name].min.js',
    chunkFormat: 'module',
    library: { type: 'module' },
    clean: true,
  },
  experiments: {
    outputModule: true,
  },
  externals: {
    jszip: 'JSZip',
  },
  optimization: {
    minimize: isProd,
    minimizer: [
      new TerserPlugin({
        terserOptions: {
          compress: { passes: 2 },
          mangle: { keep_classnames: true, keep_fnames: true },
          format: { comments: false },
        },
        extractComments: false,
      }),
    ],
    splitChunks: false,
    runtimeChunk: false,

  },
  plugins: [new webpack.DefinePlugin(defines)],
  resolve: {
    extensions: ['.js'],
  },
  performance: { hints: false },
  devtool: isProd ? false : 'source-map',
};
