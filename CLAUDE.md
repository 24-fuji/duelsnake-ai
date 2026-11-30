# CLAUDE.md

Claude Code がこのリポジトリで作業するときのルールです。

## Git のコミットとプッシュ

- **コードに変更を加えたら、その都度コミットする。コミットする前には毎回ユーザーの許可を取る。**
  変更したファイルとコミットメッセージを示し、許可が出てからコミットする。
- **プッシュは、未プッシュのコミットが 10 件以上たまったら、ユーザーの許可を取ってから行う。**
  10 件未満のときは自分からプッシュしない。
  - 未プッシュのコミット数は `git rev-list --count @{u}..HEAD` で確かめる。
  - ユーザーから明示的にプッシュを頼まれたときは件数に関係なく従う。その場合も実行の直前に確認する。
- `.claude/settings.json` で、`git commit` と `git push` は実行前に必ず確認が出るよう設定している。
  `git -C <dir> commit` のように形を変えて確認を避けてはいけない。

### コミットメッセージ

- **コミットメッセージは件名も本文も日本語で書く。**
- 先頭には、変更の種類を表す英単語や短い語句を付けてよい (`feat:` `fix:` `ci:` `docs:` `refactor:` `test:`、スコープ付きの `feat(web):` など)。
- 末尾の `Co-Authored-By:` などのトレーラー行は、決まった書式のまま英語でよい。

```
ci: Pages の配信元が GitHub Actions でなければデプロイ前に止める

- デプロイ前に Pages の build_type を確認し、設定の直し方をエラーで示す
- AI 同士の対戦テストの制限時間を 30 秒に延ばす
```

## プロジェクトの前提

- 構成とコマンドは [README.md](README.md) を参照する。
- ゲームルールは [learn/RULES.md](learn/RULES.md) が正。ルールを変えるときは、学習側 (`learn/src/env/`) と Web 側 (`web/src/game/`) を同じように直し、両方のテスト (`just test` と `just web-test`) を通す。
  Web のルール画面 (`web/src/components/RulesScreen.tsx`) の説明も合わせて直す。
- AI の入力 (観測) の仕様を変えたら、`learn/src/env/observation.rs` と `web/src/ai/observation.ts` を揃え、モデルを学習し直す。

## 学習の評価の対戦相手

- **勝率のグラフ (`docs/training/winrate-<幅>x<高さ>.png`) の対戦相手 (旧モデル) は、途中で変えない。**
  1 つのグラフの中では、学習の最初から最後まで同じモデルと対戦させる。
  - いまの相手は、学習の設定を見直す前に学習したモデル (コミット 8624940 の時点の main にある `model/recent-model/snake-model-<幅>x<高さ>.json`)。
    CSV の `old_model_games` と `old_model_created_at` で、どのモデルが相手だったかを確かめられる。
  - `just train` と `just train-resume` は、始めるたびに main のモデルを旧モデル (`model/previous-model/`) に置き直す。
    自動コミットで main のモデルが更新されたあとに再開すると、相手が変わってしまう。
    学習を始める前に、相手が変わらないかを確かめる。変わるときは、始める前にユーザーに伝えて相談する。
  - 相手が変わってしまった記録は、グラフの線につなげない (`learn/scripts/plot_winrate.py` は最初の相手との対戦だけを描く)。
- **モデルが強くなったか弱くなったかは、同じ元の相手と比べて判断する。**
  `just versus` で比べるときは `--old` で元の相手を指定する。直前のモデルとだけ比べて判断しない。
