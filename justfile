default:
    @just --list

# --- Rust (learn) 指令 ---
build-learn:
    cd learn && cargo build --release

# 自己対戦で学習する。Ctrl+C で中断するとモデルを保存 (オプションは `just train --help`)
# 通算 10 万試合 (train.commit_interval_games) ごとに最新モデルを "model update" でコミットしてプッシュする
# `just train --commit-on-interrupt` とすると、Ctrl+C で中断したときも保存した最新モデルをコミットしてプッシュする
# `just train --no-limit` とすると、制限時間なしで学習する (train-resume にも付けられる)
train *ARGS:
    cd learn && cargo run --release -- --auto-commit {{ARGS}}

# config.yaml の盤面サイズのモデル (model/recent-model/snake-model-<幅>x<高さ>.json) から学習を再開する。無ければ警告を出して新しく学習する
# train と同じく、通算 10 万試合ごとに最新モデルをコミットしてプッシュする。--commit-on-interrupt も使える
train-resume *ARGS:
    cd learn && cargo run --release -- --resume --auto-commit {{ARGS}}

# 旧モデル (main ブランチにある最新モデル) と新モデル (最新モデル) を対戦させて強さを比べる
# 既定では両方そろう盤面すべてで 1000 試合ずつ。--size 8-8 でその盤面だけ
# 旧モデルは just train / just train-resume / just versus を始めるたびに main から model/previous-model/ に置き直す
# 例: `just versus --size 8-8`、`just versus --games 2000`、`just versus --old model/models/snake-model-16x16-<日時>.json`
versus *ARGS:
    cargo run --release --manifest-path learn/Cargo.toml -- versus {{ARGS}}

# docs/training/winrate-<幅>x<高さ>.csv (旧モデルとの対戦の勝率の記録) から、同じ名前の .png のグラフを描き直す
winrate-plot:
    #!/usr/bin/env bash
    set -euo pipefail
    shopt -s nullglob
    files=(docs/training/winrate-*.csv)
    [ ${#files[@]} -gt 0 ] || { echo "docs/training/ に勝率の記録 (winrate-*.csv) がありません" >&2; exit 1; }
    for f in "${files[@]}"; do python3 learn/scripts/plot_winrate.py "$f" "${f%.csv}.png" && echo "描き直しました: ${f%.csv}.png"; done

# 学習中の最新ログを表示し続ける (学習とは別の端末で実行する)
train-watch:
    tail -n 20 -f "$(ls -t log/train-*.log | head -n 1)"

# log/ の中身を消す (ディレクトリ確保用の .gitkeep は残す)
log-clean:
    find log -mindepth 1 ! -name .gitkeep -delete

# 動作確認用の短い学習。model/ は上書きせず /tmp/duelsnake-smoke に出力する
train-smoke:
    cd learn && cargo run --release -- --games 1000 --envs 16 --out-dir /tmp/duelsnake-smoke

# config.yaml の盤面サイズを変える。例: `just field-reset 14 16` (幅 14、高さ 16)。先頭の `-` は無視する
field-reset WIDTH HEIGHT:
    #!/usr/bin/env bash
    set -euo pipefail
    w="{{WIDTH}}"; h="{{HEIGHT}}"; w="${w#-}"; h="${h#-}"
    [[ "$w" =~ ^[0-9]+$ && "$h" =~ ^[0-9]+$ ]] || { echo "幅と高さは整数で指定してください" >&2; exit 1; }
    sed -i -E "s/^( *width:) *[0-9]+/\1 $w/; s/^( *height:) *[0-9]+/\1 $h/" learn/config.yaml
    grep -n -E "^ *(width|height):" learn/config.yaml

# config.yaml の盤面サイズ (width と height) を表示する
field-check:
    grep -n -E "^ *(width|height):" learn/config.yaml

test:
    cd learn && cargo test --release

check:
    cd learn && cargo check && cargo fmt --check

clean:
    cd learn && cargo clean

# --- Web ---

# 依存パッケージをインストールする (初回のみ)
web-install:
    cd web && npm install

# 開発サーバーを http://localhost:3000 で起動する
web-dev:
    cd web && npm run dev

web-build:
    cd web && npm run build

web-test:
    cd web && npm test
