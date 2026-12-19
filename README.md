# 孫の手ツールボックス

会計事務所・経理向けの小さな便利ツール集です（万屋繕）。
GitHub Pages で公開し、各ツールはブラウザだけで動きます（サーバーなし）。

## フォルダ構成

```
magonote-toolbox/          ← このリポジトリ
  index.html               ← 入口ページ（ツール一覧）
  README.md                ← この説明
  receipt-scanner/         ← レシートスキャナー（詳しくは receipt-scanner/README.md）
    relay/                 ← 事務所の提出先（Google Apps Script）のプログラム。Apps Scriptに貼り付けて使う
  （今後のツールも、ここにフォルダを1つずつ足していく）
```

公開URL

- 入口：`https://<GitHubユーザー名>.github.io/magonote-toolbox/`
- レシートスキャナー：`https://<GitHubユーザー名>.github.io/magonote-toolbox/receipt-scanner/`

## ツールを追加・更新するときの決まりごと

1. ツールごとに、英小文字とハイフンのフォルダを1つ作る（例：`pdf-merge`）
2. 更新は、そのツールのフォルダの中だけを入れ替える（ほかのツールのフォルダには触らない）
3. 入口ページ（`index.html`）のツール一覧に1行足す
4. 同じサイトのツールはブラウザの保存領域を共有するので、保存データやキャッシュの名前は `magonote-<ツール名>` で始める
5. 各ツールの `config.js` など、自分で設定を書き込んだファイルは、更新のときに上書きしない

## 注意

- 無料プランの GitHub Pages は Public リポジトリが前提です。公開されるのはプログラムだけで、利用者のデータは含まれません
- GitHub Pages は商用のSaaS提供を主な目的とした利用を想定していません。有料提供を始めるときは、Cloudflare Pages などへ移します（このフォルダをそのまま移せます）
