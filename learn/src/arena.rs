//! 2つの学習済みモデルを対戦させて強さを比べる。学習前に取っておいた旧モデルと、学習後の新モデルの比較に使う
//!
//! どちらも ε = 0 (常に Q 値が最大の行動) で動かす。同じシードの盤面で先手 (プレイヤー 0) と後手を
//! 入れ替えて 2 試合ずつ行い、盤面の運とプレイヤー番号の偏りを打ち消す

use crate::config::{ConvLayerConfig, GameConfig, ModelConfig};
use crate::env::game::{Action, EndReason, GameEnv, GameResult, NUM_PLAYERS};
use crate::env::observation::{self, GRID_CHANNELS, TIME_REMAINING, VECTOR_FEATURES};
use crate::env::rules::Rules;
use crate::export::{self, ModelFile, TrainingInfo};
use crate::model::{NetworkSpec, QNetwork};
use crate::monitor::{hms, thousands, StatusLine};
use crate::safety;
use crate::trap::{self, DeathKind, Snapshot};
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use std::path::{Path, PathBuf};
use std::time::Instant;
use tch::{nn, Device, Tensor};

/// 対戦させるモデルの数 (旧モデルと新モデル)
pub const CONTENDERS: usize = 2;
pub const OLD: usize = 0;
pub const NEW: usize = 1;
const LABELS: [&str; CONTENDERS] = ["旧モデル", "新モデル"];

/// このティック数になっても決着がつかない試合は打ち切る (引き分けに数える)。
/// 制限時間なしで、どちらも衝突せずに回り続けて終わらない試合で、学習や対戦が止まらないようにするための安全策で、
/// ゲームのルールではない。ふつうの試合は数百ティックで終わる。学習中の試合 (trainer.rs) にも使う
pub const ABORT_TICKS: u32 = 18_000;

/// 対戦させる1モデル
pub struct Contender {
    pub path: PathBuf,
    pub training: TrainingInfo,
    pub created_at: String,
    /// モデルを学習したときのゲームルール。対戦は config.yaml のルールで行う
    pub game: GameConfig,
    /// 推論時の安全装置 (`safety`) を通して行動を選ぶか
    pub safety: bool,
    /// 制限時間なしで学習したモデルか。そうなら、残り時間の入力をいつも 1 にする (学習中と同じ)
    untimed: bool,
    spec: NetworkSpec,
    net: QNetwork,
    _vs: nn::VarStore,
}

impl Contender {
    /// モデル JSON を読む。層の構成は config.yaml ではなくモデル自身から決めるので、構成を変える前のモデルとも比べられる
    pub fn load(
        path: &Path,
        rules: &Rules,
        device: Device,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let model = ModelFile::read(path)?;
        let size = export::size_label(&model.game.grid);
        if (model.game.grid.width, model.game.grid.height) != (rules.width, rules.height) {
            return Err(format!(
                "モデル {} の盤面 {size} が config.yaml の盤面 {}x{} と異なります",
                path.display(),
                rules.width,
                rules.height
            )
            .into());
        }
        let Some((_, hidden)) = model.network.dense.split_last() else {
            return Err(format!("モデル {} に全結合層がありません", path.display()).into());
        };
        let Some((grid_channels, vector_features)) = model.input_sizes() else {
            return Err(format!(
                "モデル {} の観測の仕様がこのコードの観測と合わないので、対戦させられません",
                path.display()
            )
            .into());
        };
        let layers = ModelConfig {
            conv_layers: model
                .network
                .conv
                .iter()
                .map(|c| ConvLayerConfig {
                    channels: c.out_channels,
                    stride: c.stride,
                })
                .collect(),
            hidden_layers: hidden.iter().map(|d| d.out_features).collect(),
        };
        let spec = NetworkSpec::with_inputs(&layers, rules, grid_channels, vector_features);
        let vs = nn::VarStore::new(device);
        let mut net = QNetwork::new(&vs.root(), &spec);
        model
            .load_into(&mut net, &spec)
            .map_err(|e| format!("モデル {} を読み込めません: {e}", path.display()))?;
        Ok(Self {
            path: path.to_path_buf(),
            training: model.training,
            created_at: model.created_at,
            untimed: model.game.grid.time_limit_seconds.is_none(),
            game: model.game,
            safety: false,
            spec,
            net,
            _vs: vs,
        })
    }

    /// 1局面あたりの入力の長さ (盤面, 状態ベクトル)。観測の先頭からこの長さだけを使う
    fn input_lens(&self) -> (usize, usize) {
        let s = &self.spec;
        (
            (s.grid_channels * s.height * s.width) as usize,
            s.vector_features as usize,
        )
    }

    /// 入力の説明 (例: 盤面 17 チャネル / 状態 22 個)
    pub fn input_label(&self) -> String {
        let s = &self.spec;
        let note = if (s.grid_channels as usize, s.vector_features as usize)
            == (GRID_CHANNELS, VECTOR_FEATURES)
        {
            ""
        } else {
            "、観測の先頭部分だけを使う古いモデル"
        };
        let safety = if self.safety {
            " / 安全装置あり"
        } else {
            ""
        };
        format!(
            "入力: 盤面 {} チャネル / 状態 {} 個{note}{safety}",
            s.grid_channels, s.vector_features
        )
    }

    /// 観測をまとめて推論し、局面ごとの Q 値 (Action::ALL の順) を返す
    fn q_values(&self, grids: &[f32], vectors: &[f32], device: Device) -> Vec<Vec<f32>> {
        let s = &self.spec;
        let n = (vectors.len() as i64) / s.vector_features;
        let grid = Tensor::from_slice(grids)
            .view([n, s.grid_channels, s.height, s.width])
            .to(device);
        let vector = Tensor::from_slice(vectors)
            .view([n, s.vector_features])
            .to(device);
        let q = tch::no_grad(|| self.net.forward(&grid, &vector)).to(Device::Cpu);
        let q = Vec::<f32>::try_from(q.flatten(0, -1)).expect("Q 値の取り出しに失敗");
        q.chunks(Action::COUNT).map(<[f32]>::to_vec).collect()
    }
}

/// 対戦中の1試合
struct Match {
    env: GameEnv,
    /// seats[p] はプレイヤー p を動かすモデル (OLD か NEW)
    seats: [usize; NUM_PLAYERS],
    /// history[p] はプレイヤー p が行動を決めたときの様子 (古い順)。死に方を分析するときだけ記録する
    history: [Vec<Snapshot>; NUM_PLAYERS],
}

/// 対戦結果の集計。添字はモデル (OLD / NEW)
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Tally {
    pub games: u64,
    pub wins: [u64; CONTENDERS],
    pub draws: u64,
    /// 引き分けのうち、ABORT_TICKS で打ち切った試合
    pub aborted: u64,
    /// 勝ったときの決着の仕方 [盤面を埋めた, 相手が衝突した, 時間切れ, 千日手]
    pub win_reasons: [[u64; 4]; CONTENDERS],
    pub deaths: [u64; CONTENDERS],
    /// 衝突したもの [壁, 自分の体, お邪魔ブロック]
    pub death_causes: [[u64; 3]; CONTENDERS],
    /// 衝突したときの長さの合計
    pub death_length_sum: [u64; CONTENDERS],
    /// 死に方 [うっかり, 詰み, 判定できず]。`play` で死に方を分析したときだけ数える
    pub death_kinds: [[u64; 3]; CONTENDERS],
    /// 詰みに入ったのが何手前か [1, 2〜5, 6〜10, 11 以上]
    pub trap_moves: [[u64; 4]; CONTENDERS],
    pub trap_moves_sum: [u64; CONTENDERS],
    /// 安全装置を通して選んだ判断の回数と、そのうち Q 値が最大の行動を差し替えた回数
    pub safety_decisions: [u64; CONTENDERS],
    pub safety_overrides: [u64; CONTENDERS],
    pub score_sum: [i64; CONTENDERS],
    pub length_sum: [u64; CONTENDERS],
    pub ticks_sum: u64,
}

/// 詰みに入ったのが何手前かの区切り (`Tally::trap_moves` の添字)
fn trap_bucket(moves: u32) -> usize {
    match moves {
        0..=1 => 0,
        2..=5 => 1,
        6..=10 => 2,
        _ => 3,
    }
}

fn reason_index(reason: EndReason) -> usize {
    match reason {
        EndReason::Filled => 0,
        EndReason::Death => 1,
        EndReason::TimeUp => 2,
        EndReason::Repetition => 3,
    }
}

impl Tally {
    /// 終わった試合を数える。`result` が None なら、決着がつかずに打ち切った試合 (引き分けに数える)
    fn record(&mut self, game: &Match, result: Option<GameResult>, analyze_deaths: bool) {
        self.games += 1;
        self.ticks_sum += game.env.tick as u64;
        match result {
            Some(GameResult {
                winner: Some(p),
                reason,
            }) => {
                let c = game.seats[p];
                self.wins[c] += 1;
                self.win_reasons[c][reason_index(reason)] += 1;
            }
            Some(GameResult { winner: None, .. }) => self.draws += 1,
            None => {
                self.draws += 1;
                self.aborted += 1;
            }
        }
        let rules = game.env.rules();
        for (p, (field, &c)) in game.env.fields.iter().zip(&game.seats).enumerate() {
            self.score_sum[c] += field.snake.score as i64;
            self.length_sum[c] += field.snake.len() as u64;
            if field.snake.alive {
                continue;
            }
            self.deaths[c] += 1;
            self.death_causes[c][trap::death_cause(field, rules).index()] += 1;
            self.death_length_sum[c] += field.snake.len() as u64;
            if !analyze_deaths {
                continue;
            }
            match trap::classify(&game.history[p], rules.width, rules.height) {
                DeathKind::Blunder => self.death_kinds[c][0] += 1,
                DeathKind::Trapped { moves } => {
                    self.death_kinds[c][1] += 1;
                    self.trap_moves[c][trap_bucket(moves)] += 1;
                    self.trap_moves_sum[c] += moves as u64;
                }
                DeathKind::Unknown => self.death_kinds[c][2] += 1,
            }
        }
    }

    /// 新モデルの勝ち点の割合 (引き分けは 0.5 勝) と、その 95% 信頼区間の半幅
    pub fn new_win_rate(&self) -> (f64, f64) {
        if self.games == 0 {
            return (f64::NAN, f64::NAN);
        }
        let n = self.games as f64;
        let (win, draw) = (self.wins[NEW] as f64, self.draws as f64);
        let mean = (win + 0.5 * draw) / n;
        // 1試合の勝ち点 (1, 0.5, 0) の分散から標準誤差を求める
        let variance = (win + 0.25 * draw) / n - mean * mean;
        (mean, 1.96 * (variance.max(0.0) / n).sqrt())
    }
}

/// 試合を組む順番。偶数番目の試合で新しいシードを引き、奇数番目は同じシードで席を入れ替える
struct Schedule {
    rng: StdRng,
    rules: Rules,
    games: u64,
    started: u64,
    pair_seed: u64,
}

impl Schedule {
    fn next(&mut self) -> Option<Match> {
        if self.started >= self.games {
            return None;
        }
        if self.started.is_multiple_of(2) {
            self.pair_seed = self.rng.gen();
        }
        let mut seats = [OLD; NUM_PLAYERS];
        seats[(self.started % 2) as usize] = NEW;
        self.started += 1;
        Some(Match {
            env: GameEnv::new(self.rules, self.pair_seed),
            seats,
            history: Default::default(),
        })
    }
}

/// 旧モデル (contenders[OLD]) と新モデル (contenders[NEW]) を `games` 試合対戦させる。
/// `envs` 試合ずつ同時に進めて推論をまとめる。
/// `analyze_deaths` なら、衝突した試合がうっかりか詰みかも調べる (行動を決めるたびにフィールドの様子を取っておく)
pub fn play(
    contenders: &[Contender; CONTENDERS],
    rules: Rules,
    games: u64,
    envs: usize,
    seed: u64,
    device: Device,
    analyze_deaths: bool,
) -> Tally {
    let mut schedule = Schedule {
        rng: StdRng::seed_from_u64(seed),
        rules,
        games,
        started: 0,
        pair_seed: 0,
    };
    let mut matches: Vec<Match> = (0..envs.max(1)).map_while(|_| schedule.next()).collect();
    let mut tally = Tally::default();
    let mut full_grid = vec![0.0; GRID_CHANNELS * rules.cell_count()];
    let mut full_vector = vec![0.0; VECTOR_FEATURES];
    let (mut grids, mut vectors) = (Vec::new(), Vec::new());
    let mut status = StatusLine::new();
    let clock = Instant::now();

    while !matches.is_empty() {
        let mut actions = vec![[None; NUM_PLAYERS]; matches.len()];
        for (c, contender) in contenders.iter().enumerate() {
            let requests: Vec<(usize, usize)> = matches
                .iter()
                .enumerate()
                .flat_map(|(m, game)| {
                    (0..NUM_PLAYERS)
                        .filter(move |&p| game.seats[p] == c && game.env.needs_decision(p))
                        .map(move |p| (m, p))
                })
                .collect();
            if requests.is_empty() {
                continue;
            }
            // 観測をすべて書いてから、このモデルが使う先頭部分だけを集める
            let (cg, cv) = contender.input_lens();
            grids.clear();
            vectors.clear();
            for &(m, p) in &requests {
                if analyze_deaths {
                    let snapshot = Snapshot::of(&matches[m].env.fields[p]);
                    matches[m].history[p].push(snapshot);
                }
                observation::encode(&matches[m].env, p, &mut full_grid, &mut full_vector);
                if contender.untimed {
                    full_vector[TIME_REMAINING] = 1.0;
                }
                grids.extend_from_slice(&full_grid[..cg]);
                vectors.extend_from_slice(&full_vector[..cv]);
            }
            let q_values = contender.q_values(&grids, &vectors, device);
            for (&(m, p), q) in requests.iter().zip(q_values) {
                let a = if contender.safety {
                    let env = &matches[m].env;
                    let choice = safety::choose(&env.fields[p], env.rules(), &q);
                    tally.safety_decisions[c] += 1;
                    tally.safety_overrides[c] += u64::from(choice.overridden);
                    choice.action
                } else {
                    safety::argmax(&q)
                };
                actions[m][p] = Some(Action::from_index(a));
            }
        }
        for (game, action) in matches.iter_mut().zip(actions) {
            game.env.step(action);
        }

        // 終わった試合を集計し、次の試合に差し替える。もう組む試合が無ければ取り除く
        let mut m = 0;
        while m < matches.len() {
            let env = &matches[m].env;
            if env.result.is_none() && env.tick < ABORT_TICKS {
                m += 1;
                continue;
            }
            let result = env.result;
            tally.record(&matches[m], result, analyze_deaths);
            match schedule.next() {
                Some(game) => {
                    matches[m] = game;
                    m += 1;
                }
                None => {
                    matches.swap_remove(m);
                }
            }
        }

        if status.due() {
            status.show(format!(
                "対戦中 | {} / {} 試合 | 経過 {}",
                thousands(tally.games),
                thousands(games),
                hms(clock.elapsed())
            ));
        }
    }
    status.clear();
    tally
}

/// 対戦結果を人が読む形の行にする
pub fn report(contenders: &[Contender; CONTENDERS], tally: &Tally) -> Vec<String> {
    let n = tally.games.max(1) as f64;
    let pct = |count: u64| format!("{:5.1}%", count as f64 / n * 100.0);
    let mut lines = Vec::new();
    for (label, c) in LABELS.iter().zip(contenders) {
        lines.push(format!(
            "{label}: {} (通算 {} 試合学習 / 書き出し {} / {})",
            c.path.display(),
            thousands(c.training.games),
            c.created_at,
            c.input_label()
        ));
    }
    lines.push(format!(
        "{} 試合 (同じ盤面で先手と後手を入れ替えて 2 試合ずつ)",
        thousands(tally.games)
    ));
    for c in [NEW, OLD] {
        let [filled, death, time_up, repetition] = tally.win_reasons[c];
        lines.push(format!(
            "  {}の勝ち: {:>6} ({}) 内訳: 盤面を埋めた {} / 相手が衝突 {} / 時間切れでスコア勝ち {} / 千日手でスコア勝ち {}",
            LABELS[c],
            thousands(tally.wins[c]),
            pct(tally.wins[c]),
            thousands(filled),
            thousands(death),
            thousands(time_up),
            thousands(repetition)
        ));
    }
    lines.push(format!(
        "  引き分け      : {:>6} ({})",
        thousands(tally.draws),
        pct(tally.draws)
    ));
    if tally.aborted > 0 {
        lines.push(format!(
            "    うち打ち切り: {:>6} ({}) {} ティックまで決着がつかなかった試合",
            thousands(tally.aborted),
            pct(tally.aborted),
            thousands(ABORT_TICKS as u64)
        ));
    }
    let (rate, margin) = tally.new_win_rate();
    lines.push(format!(
        "新モデルの勝率 (引き分けは 0.5 勝): {:.1}% ± {:.1}% (95% 信頼区間)",
        rate * 100.0,
        margin * 100.0
    ));
    let verdict = if rate - margin > 0.5 {
        "新モデルのほうが強い"
    } else if rate + margin < 0.5 {
        "旧モデルのほうが強い"
    } else {
        "はっきりした差は無い (試合数を増やすと差が見えることがある)"
    };
    lines.push(format!("判定: {verdict}"));
    for c in [NEW, OLD] {
        lines.push(format!(
            "  {}: 平均スコア {:.2} / 平均の長さ {:.1} / 衝突した試合 {}",
            LABELS[c],
            tally.score_sum[c] as f64 / n,
            tally.length_sum[c] as f64 / n,
            pct(tally.deaths[c])
        ));
    }
    lines.push(format!(
        "  平均試合時間: {:.1} ティック",
        tally.ticks_sum as f64 / n
    ));
    for c in [NEW, OLD] {
        let decisions = tally.safety_decisions[c];
        if decisions > 0 {
            let overrides = tally.safety_overrides[c];
            lines.push(format!(
                "  {}の安全装置: {} 回の判断のうち {} 回 ({:.2}%) で Q 値が最大の行動を差し替えた",
                LABELS[c],
                thousands(decisions),
                thousands(overrides),
                overrides as f64 / decisions as f64 * 100.0
            ));
        }
    }
    lines.extend(death_report(tally));
    lines
}

/// 衝突した試合の内訳 (何に衝突したか、うっかりか詰みか、何手前に詰みに入ったか)
fn death_report(tally: &Tally) -> Vec<String> {
    let mut lines = Vec::new();
    let analyzed = tally.death_kinds.iter().flatten().sum::<u64>() > 0;
    if tally.deaths.iter().sum::<u64>() == 0 {
        return lines;
    }
    lines.push("衝突した試合の内訳".to_string());
    if analyzed {
        lines.push(
            "  (うっかり: 死んだ手を選んだときにまだ助かる道があった / 詰み: どの手でも助からなかった)"
                .to_string(),
        );
    }
    for c in [NEW, OLD] {
        let deaths = tally.deaths[c];
        if deaths == 0 {
            lines.push(format!("  {}: 衝突 0 試合", LABELS[c]));
            continue;
        }
        let pct = |count: u64| format!("{:.1}%", count as f64 / deaths as f64 * 100.0);
        let [wall, body, jam] = tally.death_causes[c];
        lines.push(format!(
            "  {}: 衝突 {} 試合 / 壁 {} / 自分の体 {} / お邪魔ブロック {} / 衝突したときの平均の長さ {:.1}",
            LABELS[c],
            thousands(deaths),
            thousands(wall),
            thousands(body),
            thousands(jam),
            tally.death_length_sum[c] as f64 / deaths as f64
        ));
        if !analyzed {
            continue;
        }
        let [blunder, trapped, unknown] = tally.death_kinds[c];
        lines.push(format!(
            "    うっかり {} ({}) / 詰み {} ({}) / 判定できず {} ({})",
            thousands(blunder),
            pct(blunder),
            thousands(trapped),
            pct(trapped),
            thousands(unknown),
            pct(unknown)
        ));
        if trapped > 0 {
            let [one, few, several, many] = tally.trap_moves[c];
            lines.push(format!(
                "    詰みに入ったのは: 1 手前 {} / 2〜5 手前 {} / 6〜10 手前 {} / 11 手以上前 {} (平均 {:.1} 手前)",
                thousands(one),
                thousands(few),
                thousands(several),
                thousands(many),
                tally.trap_moves_sum[c] as f64 / trapped as f64
            ));
        }
    }
    lines
}

/// 盤面ごとの結果を 1 行ずつ並べた表。`results` は (盤面, 集計) の並び
pub fn summary(results: &[(String, Tally)]) -> Vec<String> {
    let mut lines = vec![
        "まとめ (新モデルから見た結果)".to_string(),
        format!(
            "  {:<7} {:>6} {:>6} {:>6} {:>6}  {}",
            "盤面", "試合", "勝ち", "負け", "分け", "勝率 (引き分けは 0.5 勝, 95% 信頼区間)"
        ),
    ];
    for (size, tally) in results {
        let (rate, margin) = tally.new_win_rate();
        lines.push(format!(
            "  {:<9} {:>8} {:>8} {:>8} {:>8}  {:5.1}% ± {:.1}%",
            size,
            thousands(tally.games),
            thousands(tally.wins[NEW]),
            thousands(tally.wins[OLD]),
            thousands(tally.draws),
            rate * 100.0,
            margin * 100.0
        ));
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use std::fs;

    fn config() -> Config {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("config.yaml");
        Config::load(&path).unwrap()
    }

    #[test]
    fn aborted_games_count_as_draws() {
        let rules = Rules::from_config(&config().game);
        let game = Match {
            env: GameEnv::new(rules, 1),
            seats: [OLD, NEW],
            history: Default::default(),
        };
        let mut tally = Tally::default();
        tally.record(&game, None, false);
        assert_eq!((tally.games, tally.draws, tally.aborted), (1, 1, 1));
        assert_eq!(tally.wins, [0, 0]);
        assert_eq!(tally.deaths, [0, 0]);
        assert_eq!(tally.new_win_rate().0, 0.5);
    }

    /// 乱数の重みのモデルを書き出し、Contender として読み直す
    fn contender(config: &Config, dir: &Path, name: &str) -> Contender {
        let rules = Rules::from_config(&config.game);
        let spec = NetworkSpec::new(&config.model, &rules);
        let vs = nn::VarStore::new(Device::Cpu);
        let net = QNetwork::new(&vs.root(), &spec);
        let path = dir.join(name);
        ModelFile::new(config, &net, &spec, TrainingInfo::default())
            .write(&path)
            .unwrap();
        Contender::load(&path, &rules, Device::Cpu).unwrap()
    }

    fn temp_dir() -> PathBuf {
        std::env::temp_dir().join(format!(
            "duelsnake-arena-test-{}-{}",
            std::process::id(),
            chrono::Local::now().format("%H%M%S%f")
        ))
    }

    #[test]
    fn plays_all_games_with_swapped_seats() {
        tch::manual_seed(3);
        let mut config = config();
        let dir = temp_dir();
        let old = contender(&config, &dir, "old.json");
        // 層の構成が違うモデルとも対戦できる
        config.model.hidden_layers = vec![32, 16];
        let new = contender(&config, &dir, "new.json");
        let rules = Rules::from_config(&config.game);
        let contenders = [old, new];

        let tally = play(&contenders, rules, 7, 3, 1, Device::Cpu, true);
        assert_eq!(tally.games, 7);
        assert_eq!(tally.wins[OLD] + tally.wins[NEW] + tally.draws, 7);
        for c in [OLD, NEW] {
            assert_eq!(tally.win_reasons[c].iter().sum::<u64>(), tally.wins[c]);
            // 衝突した試合はすべて、何に衝突したかと死に方のどれかに数える
            assert_eq!(tally.death_causes[c].iter().sum::<u64>(), tally.deaths[c]);
            assert_eq!(tally.death_kinds[c].iter().sum::<u64>(), tally.deaths[c]);
            assert_eq!(
                tally.trap_moves[c].iter().sum::<u64>(),
                tally.death_kinds[c][1]
            );
        }
        // 同じシードなら同じ結果になる
        assert_eq!(play(&contenders, rules, 7, 3, 1, Device::Cpu, true), tally);
        // 死に方を分析しなければ、死に方だけ数えない
        let quick = play(&contenders, rules, 7, 3, 1, Device::Cpu, false);
        assert_eq!(quick.wins, tally.wins);
        assert_eq!(quick.death_causes, tally.death_causes);
        assert_eq!(quick.death_kinds, [[0; 3]; CONTENDERS]);
        let (rate, margin) = tally.new_win_rate();
        assert!((0.0..=1.0).contains(&rate) && margin >= 0.0);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn plays_old_model_that_sees_only_its_own_field() {
        tch::manual_seed(5);
        let config = config();
        let dir = temp_dir();
        let rules = Rules::from_config(&config.game);
        // 相手の盤面を足す前の観測 (盤面 9 チャネル / 状態 13 個) で学習したモデル
        let spec = NetworkSpec::with_inputs(&config.model, &rules, 9, 13);
        let vs = nn::VarStore::new(Device::Cpu);
        let net = QNetwork::new(&vs.root(), &spec);
        let path = dir.join("legacy.json");
        ModelFile::new(&config, &net, &spec, TrainingInfo::default())
            .write(&path)
            .unwrap();
        let old = Contender::load(&path, &rules, Device::Cpu).unwrap();
        assert!(old.input_label().contains("盤面 9 チャネル / 状態 13 個"));
        let new = contender(&config, &dir, "new.json");

        let tally = play(&[old, new], rules, 6, 4, 1, Device::Cpu, false);
        assert_eq!(tally.games, 6);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn safety_reduces_deaths_of_the_same_model() {
        tch::manual_seed(7);
        let config = config();
        let dir = temp_dir();
        let rules = Rules::from_config(&config.game);
        let old = contender(&config, &dir, "a.json");
        let mut new = Contender::load(&old.path, &rules, Device::Cpu).unwrap();
        new.safety = true;
        assert!(new.input_label().contains("安全装置あり"));

        // 乱数の重みのモデルはすぐ衝突するが、安全装置を通せば衝突がずっと減る
        let tally = play(&[old, new], rules, 20, 4, 3, Device::Cpu, true);
        assert_eq!(tally.safety_decisions[OLD], 0);
        assert!(tally.safety_decisions[NEW] > 0);
        assert!(tally.safety_overrides[NEW] > 0);
        assert!(tally.safety_overrides[NEW] <= tally.safety_decisions[NEW]);
        assert!(
            tally.deaths[NEW] < tally.deaths[OLD],
            "{:?} {:?}",
            tally.deaths,
            tally.death_kinds
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn same_model_on_both_sides_is_even() {
        tch::manual_seed(4);
        let config = config();
        let dir = temp_dir();
        let rules = Rules::from_config(&config.game);
        let a = contender(&config, &dir, "a.json");
        let b = Contender::load(&a.path, &rules, Device::Cpu).unwrap();

        // 同じモデル同士なら、同じ盤面で席を入れ替えた2試合は勝ち負けが入れ替わるだけになる
        let tally = play(&[a, b], rules, 20, 4, 2, Device::Cpu, false);
        assert_eq!(tally.wins[OLD], tally.wins[NEW]);
        assert_eq!(tally.score_sum[OLD], tally.score_sum[NEW]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn summary_has_a_row_per_board() {
        let tally = Tally {
            games: 4,
            wins: [1, 2],
            draws: 1,
            ..Tally::default()
        };
        let lines = summary(&[
            ("8-8".to_string(), tally.clone()),
            ("16-16".to_string(), tally),
        ]);
        assert_eq!(lines.len(), 4);
        assert!(lines[2].trim_start().starts_with("8-8"), "{}", lines[2]);
        assert!(lines[3].contains("62.5%"), "{}", lines[3]);
    }

    #[test]
    fn win_rate_counts_draws_as_half() {
        let tally = Tally {
            games: 4,
            wins: [1, 2],
            draws: 1,
            ..Tally::default()
        };
        let (rate, margin) = tally.new_win_rate();
        assert!((rate - 0.625).abs() < 1e-12);
        assert!(margin > 0.0);
    }

    #[test]
    fn rejects_model_of_another_grid_size() {
        let config = config();
        let dir = temp_dir();
        let a = contender(&config, &dir, "a.json");
        let mut other = config.game.clone();
        other.grid.width += 2;
        let err = Contender::load(&a.path, &Rules::from_config(&other), Device::Cpu)
            .err()
            .unwrap();
        assert!(err.to_string().contains("盤面"), "{err}");
        fs::remove_dir_all(dir).unwrap();
    }
}
