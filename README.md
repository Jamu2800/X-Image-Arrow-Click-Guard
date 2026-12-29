# X Image Arrow Click Guard

X（Twitter）のTL上で、画像表示のための左右矢印を連打した際に、画像を誤クリックしてしまうことを防ぐ Chrome 拡張です。

## インストール方法

この拡張はビルド工程のないContent Scriptのみで構成されているため、パッケージ拡張機能として読み込んで利用します。

1. このリポジトリをクローンするか、ソースを任意のディレクトリにダウンロードします。
2. Chromeで `chrome://extensions` を開きます。
3. 右上の「開発者モード」を有効にします。
4. 「パッケージ化されていない拡張機能を読み込む」をクリックし、ソースを置いたディレクトリを選択します。
5. X（`https://x.com`）を開くと、Content Scriptが自動で注入され動作します。

コードを変更した場合は、`chrome://extensions` で対象の拡張を再読み込みしてください。

## 制限事項

X上のDOM構造に依存して動作します。XのアップデートなどでDOM構造が変わった場合、動作しなくなる可能性があります。
また、日本語版のDOM構造を参考に作成したため、他の地域ではうまく動作しない可能性があります。

## 開発

コードの静的解析とフォーマットには ESLint と Prettier を使います（Node.js が必要）。

```sh
npm install        # 依存のインストール
npm run lint       # ESLint による静的解析
npm run lint:fix   # ESLint の自動修正可能な問題の修正
npm run format     # Prettier によるフォーマット
npm run format:check  # フォーマット状態の確認（CI 向け）
```

## ライセンス

本プロジェクトは [MIT License](LICENSE) の下で公開されます。
