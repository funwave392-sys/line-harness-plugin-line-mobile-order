#!/usr/bin/env node
/**
 * LP（docs/lp/index.html）を、そのままWebサーバーに置ける完全なHTMLにして dist-lp/ に出力する。
 * docs/lp/index.html は claude.ai のページとしても使うため <html> や <body> を持たない形で書いている。
 *   node scripts/build-lp.mjs
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const src = readFileSync('docs/lp/index.html', 'utf8')
const styleEnd = src.indexOf('</style>') + '</style>'.length
const head = src.slice(0, styleEnd)
const body = src.slice(styleEnd)
const html = `<!doctype html>
<html lang="ja">
<head>
${head}
<style>:root{padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}img{max-width:100%}[hidden]{display:none!important}</style>
</head>
<body>
${body}
</body>
</html>
`
mkdirSync('dist-lp', { recursive: true })
writeFileSync('dist-lp/index.html', html)
// 動画・画像（docs/lp/assets）もいっしょに置く
if (existsSync('docs/lp/assets')) cpSync('docs/lp/assets', 'dist-lp/assets', { recursive: true })
console.log('dist-lp/index.html を作りました')
