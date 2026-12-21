import type { CanonicalSourceRow } from "../src/lib/sourceData";

/**
 * 확정 VKOSPI 원본은 다음 영업일 13시 이후에만 공개되므로 저녁 실행과 다음 날 아침 실행의
 * VKOSPI.csv는 전일 확정분(previousSession)까지만 닿는다. 그 부품은 수집 증거가 전일 확정
 * 경계를 PENDING_PUBLICATION으로 명시하고, 부품 전체가 그 증거의 행 수만큼의 VKOSPI 지수
 * 행으로만 이뤄졌을 때만 pending VKOSPI part로 인정한다.
 */
export function isPendingVkospiPart(input: {
  rows: readonly Pick<CanonicalSourceRow, "symbol" | "type">[];
  manifest: unknown;
  maxDate: string | null;
}): boolean {
  const { rows, maxDate } = input;
  if (!rows.length || !maxDate) return false;
  if (!rows.every((row) => row.symbol === "VKOSPI" && row.type === "INDEX")) return false;
  if (!input.manifest || typeof input.manifest !== "object" || Array.isArray(input.manifest))
    return false;
  const manifest = input.manifest as {
    krxPublicationEvidence?: { calendar?: { previousSession?: unknown } | undefined } | undefined;
    vkospiEvidence?: { status?: unknown; latestDate?: unknown; rows?: unknown } | undefined;
  };
  const evidence = manifest.vkospiEvidence;
  const previousSession = manifest.krxPublicationEvidence?.calendar?.previousSession;
  return (
    !!evidence &&
    typeof evidence === "object" &&
    evidence.status === "PENDING_PUBLICATION" &&
    typeof evidence.latestDate === "string" &&
    evidence.latestDate === maxDate &&
    typeof previousSession === "string" &&
    evidence.latestDate === previousSession &&
    typeof evidence.rows === "number" &&
    Number.isInteger(evidence.rows) &&
    evidence.rows === rows.length
  );
}
