# mfrrca.com

Mornfrost 的下载通道。站点是纯静态的，内容由 `catalog.json` 决定。

## 目录

- `index.html` / `404.html` / `assets/` —— 线上直接打开的就是这些
- `CNAME` —— GitHub Pages 的自定义域
- 生成器不在这个仓库里，在 `office/mfrrca-site/`：
  `python refresh.py` 抓取 GitHub Releases 与 Modrinth，`python build.py` 重新生成 `dist/`
- 想把下载切到自建中继：改生成器里的 `RELAY_BASE`，重新 build 即可，页面代码不用动

## 许可

站点代码 MIT；列表里的文件各自遵循其仓库的许可。
