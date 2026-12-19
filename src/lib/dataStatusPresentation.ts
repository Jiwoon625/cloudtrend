import { validDate } from "./ledger/date";
import type { MarketDataset } from "./engine/dataset";
import { STRATEGY_VERSION } from "./engine/scoring";
import { ETF_POLICY } from "./engine/etfStrategy";
import { kospiPolicyVersionAt } from "./engine/kospiEntryConfirmation";

/** Mirrors pipeline's identity only. No analysis/scoring is executed to inspect data quality. */
export const dataStatusStrategyVersion = (date: string) =>
  `${STRATEGY_VERSION} / ${ETF_POLICY.version} / ${kospiPolicyVersionAt(date)}`;

export function dataStatusVolatility(
  dataset: Pick<MarketDataset, "asOfDate" | "vkospiObservations"> &
    Partial<Pick<MarketDataset, "isLive" | "tradeDates" | "kospiGateDates">>,
) {
  const observations = dataset.vkospiObservations ?? [];
  const exact = observations.filter((r) => r.date === dataset.asOfDate);
  // Same precedence as the market gate: same-session raw VKOSPI, then the
  // latest earlier raw VKOSPI (confirmed values publish the next business
  // day, so the evening dataset holds the previous session), then a
  // same-session realized-volatility fallback point.
  const exactVkospi = exact.filter((r) => r.source === "VKOSPI");
  // The lag is one trading session, proven by the dataset calendar; without
  // a calendar an earlier observation is not assumed to be the previous
  // session, however recent it looks.
  const calendar = (dataset.kospiGateDates ?? dataset.tradeDates ?? [])
    .filter((day) => day <= dataset.asOfDate)
    .sort();
  const previousSession = calendar.at(-1) === dataset.asOfDate ? calendar.at(-2) : undefined;
  const laggedMatches =
    previousSession === undefined
      ? []
      : observations.filter((r) => r.source === "VKOSPI" && r.date === previousSession);
  const lagged = laggedMatches.length === 1 ? laggedMatches[0] : undefined;
  const exactFallback = exact.filter((r) => r.source !== "VKOSPI");
  const observation =
    exactVkospi.length === 1
      ? exactVkospi[0]
      : exactVkospi.length === 0
        ? (lagged ?? (exactFallback.length === 1 ? exactFallback[0] : undefined))
        : undefined;
  if (
    !validDate(dataset.asOfDate) ||
    observations.some((r) => !validDate(r.date)) ||
    !observation ||
    ![
      "VKOSPI",
      "REALIZED_VOLATILITY_KOSPI",
      "REALIZED_VOLATILITY_KOSPI_KOSDAQ_70_30",
      "MOCK_VKOSPI",
    ].includes(observation.source) ||
    (dataset.isLive && observation.source === "MOCK_VKOSPI") ||
    observation.value === null ||
    !Number.isFinite(observation.value) ||
    observation.issues?.length
  )
    return { source: "UNCONFIRMED", date: dataset.asOfDate, label: "기준일 원본·대체 자료 미확인" };
  const label =
    observation.source === "VKOSPI"
      ? observation.date === dataset.asOfDate
        ? "원본 VKOSPI 관측"
        : `원본 VKOSPI 관측 · ${observation.date} 확정분`
      : observation.source === "MOCK_VKOSPI"
        ? "합성 VKOSPI · 실자료 아님"
        : observation.source === "REALIZED_VOLATILITY_KOSPI_KOSDAQ_70_30"
          ? "실현변동성 대체 · KOSPI/KOSDAQ 70/30"
          : "실현변동성 대체 · KOSPI";
  return { source: observation.source, date: observation.date, label };
}
