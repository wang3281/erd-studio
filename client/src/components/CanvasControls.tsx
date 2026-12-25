import type { DetailLevel, DetailMode } from "../canvas/display";
import type { RelationNotation } from "../core/share/viewUrl";
import { Icon } from "./Icon";

const MODES: Array<{ mode: DetailMode; label: string; title: string }> = [
  { mode: "auto", label: "자동", title: "확대 비율에 맞춰 정보량을 바꿉니다" },
  { mode: "overview", label: "간략", title: "테이블 이름만 표시 (자동에서는 50% 미만)" },
  { mode: "keys", label: "PK·FK", title: "키와 상태 컬럼만 표시 (자동에서는 50~100%)" },
  { mode: "full", label: "전체", title: "모든 컬럼과 타입 표시 (자동에서는 100% 초과)" },
];

export function CanvasControls({
  mode,
  level,
  notation,
  canArrange,
  onArrange,
  onReset,
  onChangeMode,
  onChangeNotation,
}: {
  mode: DetailMode;
  level: DetailLevel;
  notation: RelationNotation;
  canArrange: boolean;
  onArrange: () => void;
  onReset: () => void;
  onChangeMode: (mode: DetailMode) => void;
  onChangeNotation: (notation: RelationNotation) => void;
}) {
  return (
    <div className="canvas-controls" role="group" aria-label="캔버스 보기 설정" lang="ko">
      <div className="control-group">
        <button
          type="button"
          onClick={onArrange}
          disabled={!canArrange}
          title={canArrange ? "도메인별로 묶어 다시 배치합니다" : "편집 권한이 있어야 배치를 바꿀 수 있습니다"}
        >
          <Icon name="layout" />자동 정렬
        </button>
        <button type="button" onClick={onReset} title="필터와 포커스를 지우고 전체를 화면에 맞춥니다">
          <Icon name="fit" />뷰 초기화
        </button>
      </div>
      <div className="control-group" role="group" aria-label="시맨틱 줌 모드">
        {MODES.map((item) => (
          <button
            key={item.mode}
            type="button"
            aria-pressed={mode === item.mode}
            data-current={(mode === "auto" && item.mode === level) || undefined}
            title={item.title}
            onClick={() => onChangeMode(item.mode)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div className="control-group">
        <button
          type="button"
          aria-pressed={notation === "crow"}
          title="관계선 끝을 까마귀발 기호로 표시합니다"
          onClick={() => onChangeNotation(notation === "crow" ? "arrow" : "crow")}
        >
          까마귀발
        </button>
      </div>
    </div>
  );
}
