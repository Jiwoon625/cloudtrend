import { chartReadyPath, type ChartIdentity } from "./instrumentChartContract";

export type ChartPreparationState = "PREPARING" | "INCOMPLETE" | "COMPLETED_VERIFIED" | "UNKNOWN";
export interface ChartPreparationStatus extends ChartIdentity {
  version: "chart-preparation-v1";
  status: ChartPreparationState;
  recent: boolean;
  full: boolean;
  updatedAt?: string;
}
export function chartPreparationPath(identity: ChartIdentity) {
  return chartReadyPath(identity, "scored").replace(
    "scored-ready.json.gz",
    "publication-status.json.gz",
  );
}
export function chartPreparationLabel(status: ChartPreparationState) {
  if (status === "COMPLETED_VERIFIED") return "스크리닝 게시 완료 · 전체 차트 검증 완료";
  if (status === "INCOMPLETE")
    return "스크리닝 게시 완료 · 차트 검증 미완료 · 다시 준비해야 합니다.";
  if (status === "UNKNOWN") return "스크리닝 게시 완료 · 차트 검증 상태를 확인하지 못했습니다.";
  return "스크리닝 게시 완료 · 차트 준비·검증 중";
}
