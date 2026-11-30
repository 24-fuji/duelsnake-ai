"""学習の経過 (旧モデルとの対戦の勝率) の CSV から PNG のグラフを描く。

使い方: python3 plot_winrate.py <winrate-WxH.csv> <winrate-WxH.png>

CSV は学習 (learn/src/progress.rs) がモデルを保存するたびに 1 行ずつ足す。
グラフの文字は、日本語のフォントが無い環境でも崩れないよう英語にしている。

学習を再開すると旧モデル (main のモデル) が置き直されるので、途中で対戦相手が変わることがある。
相手が変わると勝率を比べられないので、最初の相手 (いちばん少ない試合数の行の相手) との対戦の行だけを描く。

制限時間なし (--no-limit) で学習した区間 (CSV の no_limit 列が 1 の行) は、新モデルの線を別の色で描き、背景にも色を付ける。
制限時間なしでは試合が衝突まで続くので、衝突した試合の割合や勝率が制限時間ありの区間と変わりやすいため。
no_limit 列が無い古い CSV の行は、制限時間ありとして扱う。
"""

import csv
import re
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib.ticker import FuncFormatter  # noqa: E402

NEW_COLOR = "#2a6fdb"
NO_LIMIT_COLOR = "#f47230"
OLD_COLOR = "#9a9a9a"


def read_rows(path: Path) -> list[dict[str, str]]:
    with path.open(newline="") as f:
        rows = [r for r in csv.DictReader(f) if r.get("games")]
    return sorted(rows, key=lambda r: int(r["games"]))


def first_opponent_rows(rows: list[dict[str, str]]) -> list[dict[str, str]]:
    """最初の相手との対戦の行だけを返す (rows は試合数の順)"""
    first = rows[0]["old_model_created_at"]
    return [r for r in rows if r["old_model_created_at"] == first]


def is_no_limit(row: dict[str, str]) -> bool:
    return (row.get("no_limit") or "").strip().lower() in ("1", "true")


def runs(no_limit: list[bool]) -> list[tuple[int, int, bool]]:
    """同じ設定 (制限時間あり / なし) が続く区間 (start, end, no_limit) を返す。end は含まない"""
    result = []
    start = 0
    for i in range(1, len(no_limit) + 1):
        if i == len(no_limit) or no_limit[i] != no_limit[start]:
            result.append((start, i, no_limit[start]))
            start = i
    return result


def thousands(x: float, _pos: int = 0) -> str:
    return f"{x / 1000:,.0f}k" if x >= 1000 else f"{x:,.0f}"


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit("usage: plot_winrate.py <csv> <png>")
    csv_path, png_path = Path(sys.argv[1]), Path(sys.argv[2])
    rows = read_rows(csv_path)
    if not rows:
        sys.exit(f"{csv_path} に記録がありません")
    rows = first_opponent_rows(rows)

    games = [int(r["games"]) for r in rows]
    rate = [float(r["win_rate"]) * 100 for r in rows]
    ci = [float(r["win_rate_ci95"]) * 100 for r in rows]
    new_death = [float(r["new_death_rate"]) * 100 for r in rows]
    old_death = [float(r["old_death_rate"]) * 100 for r in rows]
    match = re.search(r"winrate-(\d+x\d+)", csv_path.name)
    size = match.group(1) if match else csv_path.stem
    eval_games = int(rows[-1]["eval_games"])
    old_games = int(rows[-1]["old_model_games"])
    no_limit = [is_no_limit(r) for r in rows]
    mixed = any(no_limit)
    segments = runs(no_limit)

    def color(flag: bool) -> str:
        return NO_LIMIT_COLOR if flag else NEW_COLOR

    def label(text: str, flag: bool, labeled: set) -> str | None:
        """区間ごとに線を分けて描くので、凡例には設定ごとに 1 回だけ載せる"""
        if (text, flag) in labeled:
            return None
        labeled.add((text, flag))
        if not mixed:
            return text
        return f"{text} (no time limit)" if flag else f"{text} (time limit)"

    def span(start: int, end: int) -> tuple[int, int]:
        """区間の線は、前の区間の最後の点からつなげて描く"""
        return max(start - 1, 0), end

    fig, (ax_rate, ax_death) = plt.subplots(
        2, 1, figsize=(9, 6.5), sharex=True, height_ratios=[3, 2]
    )
    fig.suptitle(
        f"DuelSnake {size}: new model vs old model (main, {old_games:,} games trained)",
        fontsize=12,
    )

    # 制限時間なしの区間の背景に色を付ける
    shaded = False
    for start, end, flag in segments:
        if not flag:
            continue
        lo, hi = span(start, end)
        for ax in (ax_rate, ax_death):
            ax.axvspan(
                games[lo],
                games[hi - 1],
                color=NO_LIMIT_COLOR,
                alpha=0.08,
                linewidth=0,
                label=None if shaded or ax is ax_death else "trained without time limit (--no-limit)",
            )
        shaded = True

    ax_rate.axhline(50, color=OLD_COLOR, linestyle="--", linewidth=1)
    labeled: set = set()
    for start, end, flag in segments:
        lo, hi = span(start, end)
        ax_rate.fill_between(
            games[lo:hi],
            [r - c for r, c in zip(rate[lo:hi], ci[lo:hi])],
            [r + c for r, c in zip(rate[lo:hi], ci[lo:hi])],
            color=color(flag),
            alpha=0.18,
            linewidth=0,
            # 信頼区間の凡例は 1 つで足りる (色は線の色と同じ)
            label=None if start > 0 else "95% confidence interval",
        )
        ax_rate.plot(
            games[lo:hi],
            rate[lo:hi],
            color=color(flag),
            marker="o",
            markersize=3,
            label=label("win rate of new model", flag, labeled),
        )
    ax_rate.annotate(
        f"{rate[-1]:.1f}%",
        (games[-1], rate[-1]),
        textcoords="offset points",
        xytext=(6, 0),
        va="center",
        color=color(no_limit[-1]),
        fontsize=9,
    )
    low = min(min(r - c for r, c in zip(rate, ci)), 40)
    high = max(max(r + c for r, c in zip(rate, ci)), 60)
    ax_rate.set_ylim(max(0, low - 5), min(100, high + 5))
    ax_rate.set_ylabel(f"win rate (%)\n{eval_games:,} games each, draw = 0.5")
    ax_rate.legend(loc="best", fontsize=9)
    ax_rate.grid(alpha=0.3)

    labeled = set()
    for start, end, flag in segments:
        lo, hi = span(start, end)
        ax_death.plot(
            games[lo:hi],
            new_death[lo:hi],
            color=color(flag),
            marker="o",
            markersize=3,
            label=label("new model", flag, labeled),
        )
    ax_death.plot(games, old_death, color=OLD_COLOR, marker="o", markersize=3, label="old model")
    ax_death.set_ylim(0, 100)
    ax_death.set_ylabel("games with a\ncollision (%)")
    ax_death.set_xlabel("games trained (new model)")
    ax_death.legend(loc="best", fontsize=9)
    # 右端の数値のラベルが切れないよう、右に余白を取る
    ax_death.set_xlim(0, games[-1] * 1.06)
    ax_death.grid(alpha=0.3)
    ax_death.xaxis.set_major_formatter(FuncFormatter(thousands))

    fig.tight_layout()
    png_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = png_path.with_name(png_path.name + ".tmp.png")
    fig.savefig(tmp, dpi=110)
    tmp.replace(png_path)


if __name__ == "__main__":
    main()
