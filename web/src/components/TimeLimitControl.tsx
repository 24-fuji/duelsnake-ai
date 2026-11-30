import { useEffect, useRef, useState } from "react";
import { MAX_TIME_LIMIT, nearestStep, parseTimeLimit, TIME_LIMIT_STEPS } from "../game/timeLimit";

interface Props {
  /** 制限時間 (秒)。0 は制限なし */
  value: number;
  onChange: (seconds: number) => void;
}

/** 入力欄に出す文字。制限なしは空欄にして「なし」を薄く出す */
const draftOf = (seconds: number) => (seconds === 0 ? "" : String(seconds));

/**
 * 制限時間の設定。スライダー (左端が制限なし、その次から 30〜120 秒を 10 秒刻み) と、
 * その横の秒数の入力欄のどちらでも選べる。入力欄は Enter か、欄から離れたときに決まる
 */
export function TimeLimitControl({ value, onChange }: Props) {
  const [draft, setDraft] = useState(() => draftOf(value));
  /** Escape で入力を取り消したか。取り消したときは、欄から離れても決めない */
  const cancelRef = useRef(false);
  // スライダーで変えたときは、入力欄の数字も合わせる
  useEffect(() => setDraft(draftOf(value)), [value]);

  const commit = () => {
    const seconds = cancelRef.current ? null : parseTimeLimit(draft);
    cancelRef.current = false;
    if (seconds === null) {
      setDraft(draftOf(value));
      return;
    }
    setDraft(draftOf(seconds));
    if (seconds !== value) onChange(seconds);
  };

  return (
    <div className="mode-field time-limit">
      制限時間
      <input
        type="range"
        aria-label="制限時間"
        min={0}
        max={TIME_LIMIT_STEPS.length - 1}
        step={1}
        list="time-limit-steps"
        value={nearestStep(value)}
        onChange={(e) => onChange(TIME_LIMIT_STEPS[Number(e.target.value)])}
        // マウスで動かしたあともフォーカスが残ると、Enter や矢印キーをゲームに渡せないので外す
        onPointerUp={(e) => e.currentTarget.blur()}
      />
      <datalist id="time-limit-steps">
        {TIME_LIMIT_STEPS.map((_, i) => (
          <option key={i} value={i} />
        ))}
      </datalist>
      <span className="time-limit-value">
        <input
          type="text"
          inputMode="numeric"
          className="time-limit-input"
          aria-label={`制限時間の秒数 (空欄か 0 で制限なし、最大 ${MAX_TIME_LIMIT} 秒)`}
          placeholder="なし"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              // 決めたあとはフォーカスを外し、矢印キーやスペースをゲームに渡す
              e.currentTarget.blur();
            } else if (e.key === "Escape") {
              cancelRef.current = true;
              e.currentTarget.blur();
            }
          }}
        />
        {draft.trim() !== "" && "秒"}
      </span>
    </div>
  );
}
