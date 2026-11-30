import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AiPlayer, type Decision } from "../ai/agent";
import { collisionAhead, type AssistLevel } from "../ai/assist";
import type { SnakeModel } from "../ai/model";
import { CHEAT_WIN_SCORES, useCheatCodes } from "../cheats";
import { GameEnv, type Action } from "../game/game";
import { rulesFromConfig, withTimeLimit } from "../game/rules";
import { Board } from "./Board";
import { Confetti } from "./Confetti";
import { PLAYER_PALETTES } from "./draw";
import { useGestures, type Gesture } from "./gestures";
import { PlayerPanel } from "./PlayerPanel";

export type Mode = "human_vs_ai" | "ai_vs_ai";
/** パソコン版はキーボードで操作して両方の盤面を並べる。携帯版はタッチで操作し、片方の盤面を右上のワイプに小さく映す */
export type Layout = "pc" | "mobile";
type Status = "ready" | "running" | "paused" | "over";

export const KEY_ACTIONS: Record<string, Action> = {
  ArrowUp: "up",
  KeyW: "up",
  ArrowDown: "down",
  KeyS: "down",
  ArrowLeft: "left",
  KeyA: "left",
  ArrowRight: "right",
  KeyD: "right",
  Space: "boost",
  KeyE: "use_item",
};

const AUTO_RESTART_DELAY_MS = 1500;

interface Props {
  model: SnakeModel;
  mode: Mode;
  /** 制限時間 (秒)。0 なら制限なし。モデルを学習したときの制限時間は使わない */
  timeLimitSeconds: number;
  /** 人間が衝突を選んだとき AI の判断に差し替える範囲 */
  assist?: AssistLevel;
  /** チートコードでモードを切り替える (App が持つモードを変える) */
  onModeChange?: (mode: Mode) => void;
  /** ゲームの進行速度の倍率 */
  speed: number;
  /** 試合が終わったら自動で次の試合を始める (AI 同士のみ) */
  autoRestart: boolean;
  /** 画面を開いた直後に試合を始める */
  autoStart?: boolean;
  layout: Layout;
  /** false の間 (ルール画面を開いている間) は止めておき、キー入力も受け付けない */
  active: boolean;
  /** 人間がスコア判定 (時間切れ・千日手) で AI に勝ったとき、紙吹雪を出すか (難易度が高いときだけ出す) */
  confettiOnWin?: boolean;
}

export function GameScreen({ model, mode, timeLimitSeconds, assist = "none", onModeChange, speed, autoRestart, autoStart = false, layout, active, confettiOnWin = false }: Props) {
  const rules = useMemo(
    () => withTimeLimit(rulesFromConfig(model.info.game), timeLimitSeconds),
    [model, timeLimitSeconds],
  );
  const ais = useMemo(
    () =>
      mode === "human_vs_ai"
        ? [null, new AiPlayer(model, 0)]
        : [new AiPlayer(model, 0), new AiPlayer(model, 0)],
    [model, mode],
  );
  /** 人間の補助に使う AI。人間の対戦でなければ使わない */
  const assistAi = useMemo(() => new AiPlayer(model, 0), [model]);
  const names = mode === "human_vs_ai" ? ["You", "AI"] : ["AI 1", "AI 2"];

  const envRef = useRef<GameEnv | null>(null);
  if (envRef.current === null) envRef.current = new GameEnv(rules);
  const decisionsRef = useRef<(Decision | null)[]>([null, null]);
  const inputsRef = useRef<Action[]>([]);
  const [status, setStatus] = useState<Status>("ready");
  const statusRef = useRef(status);
  const [version, setVersion] = useState(0);
  /** この結果がチートコードで作ったものか。結果の見出しに小さく印を付ける */
  const [cheated, setCheated] = useState(false);
  const cheatedRef = useRef(false);
  const [tally, setTally] = useState({ wins: [0, 0], draws: 0 });
  /** 携帯版の AI 同士で大きく映すプレイヤー。もう一方はワイプに映す */
  const [focus, setFocus] = useState(0);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);
  useEffect(() => {
    cheatedRef.current = cheated;
  }, [cheated]);

  const activeRef = useRef(active);
  useEffect(() => {
    activeRef.current = active;
    if (!active && statusRef.current === "running") setStatus("paused");
  }, [active]);

  const start = useCallback(() => {
    if (envRef.current?.isOver) {
      envRef.current = new GameEnv(rules);
      decisionsRef.current = [null, null];
    }
    inputsRef.current = [];
    setCheated(false);
    // 設定欄などにフォーカスが残っていると矢印キーやスペースを奪われるので外す
    (document.activeElement as HTMLElement | null)?.blur?.();
    setStatus("running");
    setVersion((v) => v + 1);
  }, [rules]);

  useEffect(() => {
    if (autoStart) start();
    // 開いた直後に一度だけ始める
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const tick = useCallback(() => {
    const env = envRef.current!;
    const inputs: [Action[], Action[]] = [[], []];
    ais.forEach((ai, player) => {
      if (ai && env.needsDecision(player)) {
        const decision = ai.decide(env, player);
        decisionsRef.current[player] = decision;
        inputs[player].push(decision.action);
      }
    });
    if (!ais[0]) {
      inputs[0] = inputsRef.current.splice(0);
      // 補助の対象になる衝突を選んでしまったときは、AI の判断を採用する (AI も衝突を選べばそのまま衝突する)
      if (collisionAhead(env, 0, inputs[0], assist)) inputs[0] = [assistAi.decide(env, 0).action];
    }
    env.step(inputs);
  }, [ais, assist, assistAi]);

  // ゲームループ: 経過時間に応じて決まった間隔でティックを進める
  useEffect(() => {
    if (status !== "running") return;
    const tickMs = (rules.tickSeconds * 1000) / speed;
    let last = performance.now();
    let pending = 0;
    let frameId = 0;

    const frame = (now: number) => {
      pending += Math.min(now - last, 250);
      last = now;
      const env = envRef.current!;
      let ticked = false;
      while (pending >= tickMs && !env.isOver) {
        pending -= tickMs;
        tick();
        ticked = true;
      }
      if (ticked) setVersion((v) => v + 1);
      if (env.result) {
        const { winner } = env.result;
        setTally((t) =>
          winner === null
            ? { ...t, draws: t.draws + 1 }
            : { ...t, wins: t.wins.map((n, p) => (p === winner ? n + 1 : n)) },
        );
        setStatus("over");
        return;
      }
      frameId = requestAnimationFrame(frame);
    };
    frameId = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(frameId);
  }, [status, speed, rules, tick]);

  useEffect(() => {
    if (!active || status !== "over" || !autoRestart || mode !== "ai_vs_ai") return;
    const timer = setTimeout(start, AUTO_RESTART_DELAY_MS);
    return () => clearTimeout(timer);
  }, [active, status, autoRestart, mode, start]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!activeRef.current) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      const current = statusRef.current;
      if (e.code === "Enter") {
        e.preventDefault();
        if (current !== "running") start();
        return;
      }
      if (e.code === "KeyP") {
        if (current === "running") setStatus("paused");
        else if (current === "paused") setStatus("running");
        return;
      }
      const action = KEY_ACTIONS[e.code];
      if (!action || ais[0]) return;
      e.preventDefault();
      if (!e.repeat && current === "running") inputsRef.current.push(action);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [start, ais]);

  // 携帯版: スワイプで向きを変え、長押しでブースト、ダブルタップでアイテムを使う。止まっているときはタップで開始する
  const onGesture = useCallback(
    (gesture: Gesture) => {
      const current = statusRef.current;
      if (current !== "running") {
        if (gesture.kind === "tap") start();
        return;
      }
      if (ais[0]) return;
      if (gesture.kind === "swipe") inputsRef.current.push(gesture.direction);
      else if (gesture.kind === "long_press") inputsRef.current.push("boost");
      else if (gesture.kind === "double_tap") inputsRef.current.push("use_item");
    },
    [start, ais],
  );
  const gestures = useGestures(onGesture);

  // チートコード `WIN FORCE` (ゲームの状態を問わず使える): 人間が時間切れのスコア判定で AI に勝った結果にする
  const forceWin = useCallback(() => {
    const env = envRef.current!;
    // 試合が終わったあとに入力されたときは、すでに数えた勝敗を取り消して結果を差し替える
    if (statusRef.current === "over" && !cheatedRef.current && env.result) {
      const { winner } = env.result;
      setTally((t) =>
        winner === null
          ? { ...t, draws: t.draws - 1 }
          : { ...t, wins: t.wins.map((n, p) => (p === winner ? n - 1 : n)) },
      );
    }
    env.fields.forEach((field, p) => (field.snake.score = CHEAT_WIN_SCORES[p]));
    // 制限時間なしのときは、時計はそのままにする
    if (rules.timeLimitTicks !== null) env.tick = rules.timeLimitTicks;
    env.result = { winner: 0, reason: "time_up" };
    // 勝敗の記録 (tally) には数えない
    setCheated(true);
    setStatus("over");
    setVersion((v) => v + 1);
  }, [rules]);
  useCheatCodes(
    {
      forceWin: mode === "human_vs_ai" ? forceWin : undefined,
      vsAi: mode !== "human_vs_ai" && onModeChange ? () => onModeChange("human_vs_ai") : undefined,
      aiVsAi: mode !== "ai_vs_ai" && onModeChange ? () => onModeChange("ai_vs_ai") : undefined,
    },
    active,
  );

  const env = envRef.current;
  const remainingTicks = env.remainingTicks;
  const timer =
    remainingTicks === null
      ? `経過 ${(env.tick * rules.tickSeconds).toFixed(1)} 秒 (制限なし)`
      : `残り ${(remainingTicks * rules.tickSeconds).toFixed(1)} 秒`;
  const tallyText = `${names[0]} ${tally.wins[0]} 勝 / ${names[1]} ${tally.wins[1]} 勝 / 引き分け ${tally.draws}`;
  const board = (player: number) => (
    <Board
      field={env.fields[player]}
      rules={rules}
      palette={PLAYER_PALETTES[player]}
      version={version}
      fill={layout === "mobile"}
    />
  );
  const panel = (player: number) => (
    <PlayerPanel
      title={names[player]}
      field={env.fields[player]}
      rules={rules}
      palette={PLAYER_PALETTES[player]}
      decision={ais[player] ? decisionsRef.current[player] : undefined}
      actions={model.info.actions}
    />
  );
  const scoreBar = <ScoreBar scores={[env.fields[0].snake.score, env.fields[1].snake.score]} names={names} />;
  const touch = layout === "mobile";
  const result = status === "over" ? env.result : null;
  const verdict = result ? verdictView(env, names, mode) : null;
  const overlay = status !== "running" && (
    <div className="overlay">
      {verdict ? (
        <>
          <p className="result-title" style={{ color: verdict.color }}>
            {verdict.title.map((line, i) => (
              <span key={i}>
                {i > 0 && <br />}
                {line}
              </span>
            ))}
            {cheated && <small className="cheat-mark"> c</small>}
          </p>
          <p>{verdict.detail}</p>
        </>
      ) : (
        <p>
          {status === "ready"
            ? touch
              ? "タップで開始"
              : "Enter キーで開始"
            : touch
              ? "一時停止中 (タップで再開)"
              : "一時停止中 (P で再開)"}
        </p>
      )}
      {touch && status === "over" && <p className="hint">タップでもう一度</p>}
    </div>
  );
  const celebrate =
    confettiOnWin &&
    mode === "human_vs_ai" &&
    result?.winner === 0 &&
    (result.reason === "time_up" || result.reason === "repetition");

  if (layout === "mobile") {
    const watching = mode === "ai_vs_ai";
    const main = watching ? focus : 0;
    const sub = 1 - main;
    return (
      <div className="game mobile">
        {celebrate && <Confetti />}
        <div className="mobile-top">
          <div className="mobile-status">
            {scoreBar}
            <span className="timer">{timer}</span>
            <span>
              スコア {names[0]} {env.fields[0].snake.score} : {env.fields[1].snake.score} {names[1]}
            </span>
            <span className="tally">{tallyText}</span>
            {status === "running" ? (
              <button onClick={() => setStatus("paused")}>一時停止</button>
            ) : (
              <button onClick={start}>{status === "over" ? "もう一度" : status === "paused" ? "再開" : "開始"}</button>
            )}
          </div>
          <div
            className={watching ? "wipe swappable" : "wipe"}
            style={{ borderColor: PLAYER_PALETTES[sub].head }}
            title={watching ? `タップで${names[sub]}を大きく映す` : names[sub]}
            onClick={watching ? () => setFocus(sub) : undefined}
          >
            {board(sub)}
          </div>
        </div>
        <div className="stage" {...gestures}>
          {board(main)}
          {overlay}
        </div>
        {panel(main)}
      </div>
    );
  }

  return (
    <div className="game">
      {celebrate && <Confetti />}
      {scoreBar}
      <div className="topbar">
        <span className="timer">{timer}</span>
        <span className="tally">{tallyText}</span>
        {status === "running" ? (
          <button onClick={() => setStatus("paused")}>一時停止 (P)</button>
        ) : (
          <button onClick={start}>{status === "over" ? "もう一度 (Enter)" : "開始 (Enter)"}</button>
        )}
      </div>
      <div className="boards">
        {[0, 1].map((player) => (
          <div className="side" key={player}>
            {board(player)}
            {panel(player)}
          </div>
        ))}
        {overlay}
      </div>
    </div>
  );
}

/** 2 人のスコアの比で境目を決める共有バー。拮抗していれば真ん中になる */
function ScoreBar({ scores, names }: { scores: number[]; names: string[] }) {
  const total = scores[0] + scores[1];
  const share = total > 0 ? (100 * scores[0]) / total : 50;
  return (
    <div className="score-bar" title={`${names[0]} ${scores[0]} : ${scores[1]} ${names[1]}`}>
      <div className="score-bar-fill" style={{ width: `${share}%`, background: PLAYER_PALETTES[0].body }} />
      <div className="score-bar-rest" style={{ background: PLAYER_PALETTES[1].body }} />
    </div>
  );
}

const WIN_COLOR = "#fdd835";
const LOSE_COLOR = "#ef5350";
const DRAW_COLOR = "#cfd8dc";

/** 試合結果の見出しと、最終スコア・決着の理由 */
function verdictView(env: GameEnv, names: string[], mode: Mode): { title: string[]; color: string; detail: string } {
  const result = env.result!;
  let title: string[];
  let color: string;
  if (result.winner === null) {
    title = ["DRAW"];
    color = DRAW_COLOR;
  } else if (mode === "human_vs_ai") {
    const won = result.winner === 0;
    title = [won ? "You WIN" : "You LOSE"];
    color = won ? WIN_COLOR : LOSE_COLOR;
  } else {
    title = ["WINNER", names[result.winner]];
    color = PLAYER_PALETTES[result.winner].head;
  }
  let reason: string;
  if (result.reason === "time_up") {
    reason = "時間切れ・スコア判定";
  } else if (result.reason === "repetition") {
    reason = "同じ動きの繰り返し (千日手)・スコア判定";
  } else if (result.reason === "filled") {
    reason = env.fields.every((f) => f.isFilled(env.rules))
      ? "両者が盤面を埋めた・スコア判定"
      : `${names[result.winner!]}が盤面を埋めた`;
  } else if (env.fields.every((f) => !f.snake.alive)) {
    reason = "両者衝突・スコア判定";
  } else {
    reason = `${names[1 - result.winner!]}が衝突`;
  }
  const [a, b] = env.fields.map((f) => f.snake.score);
  return { title, color, detail: `最終スコア ${names[0]} ${a} : ${b} ${names[1]} (${reason})` };
}
