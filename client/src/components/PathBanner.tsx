import { Fragment } from "react";
import type { ERDSchema } from "../core/model/types";
import type { JoinPath } from "../core/model/graph";
import { Icon } from "./Icon";

export function PathBanner({
  schema,
  path,
  joinPath,
  onSelectTable,
  onClose,
}: {
  schema: Pick<ERDSchema, "entities">;
  path: { fromId: string; toId: string | null };
  joinPath: JoinPath | null;
  onSelectTable: (entityId: string) => void;
  onClose: () => void;
}) {
  const nameOf = (id: string) => schema.entities.find((entity) => entity.id === id)?.name ?? "";
  const tables = joinPath?.order ?? [path.fromId, ...(path.toId ? [path.toId] : [])];

  return (
    <section className="path-banner" aria-label="조인 경로" aria-live="polite" lang="ko">
      <span className="path-banner-icon"><Icon name="path" /></span>
      <div>
        <p>
          {path.toId === null
            ? "도착 테이블을 선택하세요"
            : joinPath
              ? `최단 조인 경로 · 조인 ${joinPath.order.length - 1}번`
              : "두 테이블을 잇는 관계가 없습니다"}
        </p>
        <ol>
          {tables.map((id, index) => (
            <Fragment key={id}>
              {index > 0 && <li aria-hidden="true" className="path-arrow">{joinPath ? "→" : "⇢"}</li>}
              <li>
                <button
                  type="button"
                  data-end={index === 0 || index === tables.length - 1 || undefined}
                  disabled={path.toId === null}
                  onClick={() => onSelectTable(id)}
                >
                  {nameOf(id)}
                </button>
              </li>
            </Fragment>
          ))}
        </ol>
      </div>
      <button type="button" className="icon-button" aria-label="조인 경로 닫기" title="닫기 (Esc)" onClick={onClose}>
        <Icon name="close" />
      </button>
    </section>
  );
}
