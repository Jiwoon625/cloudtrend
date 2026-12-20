import { chartReadyPath, type ChartIdentity } from "./instrumentChartContract";

export type ChartPreparationState = "PREPARING" | "INCOMPLETE" | "COMPLETED_VERIFIED" | "UNKNOWN";
export interface ChartPreparationStatus extends ChartIdentity {
  version: "chart-preparation-v1";
  status: ChartPreparationState;
  recent: boolean;
  full: boolean;
  updatedAt?: string;
  /** Marker verification counts, stored with the status so polling never needs
   * to download the full screening pointer just to count rows. */
  expected?: { stocks: number; etfs: number };
}

/** Status polling cadence. Each poll is a small status object read, but an
 * abandoned tab must not poll forever: stop on terminal states and cap the
 * number of polls (30 x 60s = 30 minutes, then a manual refresh rechecks).
 * Failed fetches count toward the cap too. */
export const CHART_PREPARATION_POLL_MS = 60_000;
export const CHART_PREPARATION_MAX_POLLS = 30;
export function chartPreparationPollIntervalMs(
  status: ChartPreparationState | undefined,
  fetchCount: number,
): number | false {
  if (status === "COMPLETED_VERIFIED" || status === "INCOMPLETE") return false;
  if (fetchCount >= CHART_PREPARATION_MAX_POLLS) return false;
  return CHART_PREPARATION_POLL_MS;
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
