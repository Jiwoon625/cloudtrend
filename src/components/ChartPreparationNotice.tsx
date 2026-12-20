import { useInstrumentChartOwner } from "@/lib/instrumentChartCache";
import { useQuery } from "@tanstack/react-query";
import { supabase, userId } from "@/lib/cloud";
import { getChartPreparationStatusServer } from "@/lib/instrumentCharts.functions";
import {
  chartPreparationLabel,
  chartPreparationPollIntervalMs,
  type ChartPreparationStatus,
} from "@/lib/chartPreparation";
import type { ChartIdentity } from "@/lib/instrumentChartContract";

export function ChartPreparationNotice({ identity }: { identity: ChartIdentity }) {
  const { owner } = useInstrumentChartOwner();
  const query = useQuery({
    enabled: owner !== null,
    queryKey: ["chart-preparation", owner, identity.inputFingerprint, identity.resultDigest],
    queryFn: async () => {
      const owner = await userId();
      const { data, error } = await supabase.auth.getSession();
      if (error || !data.session) throw new Error("로그인을 확인하세요.");
      const status = await getChartPreparationStatusServer({
        data: { ...identity, accessToken: data.session.access_token },
        signal: AbortSignal.timeout(12_000),
      });
      if (owner !== (await userId())) throw new Error("로그인 계정이 변경됐습니다.");
      return status as ChartPreparationStatus;
    },
    staleTime: 45_000,
    gcTime: 0,
    retry: false,
    refetchInterval: (query) =>
      chartPreparationPollIntervalMs(
        query.state.data?.status,
        query.state.dataUpdateCount + query.state.errorUpdateCount,
      ),
  });
  const status = query.isError ? "UNKNOWN" : (query.data?.status ?? "UNKNOWN");
  return (
    <p
      role="status"
      className="mb-3 rounded border border-border p-3 text-xs text-muted-foreground"
    >
      {query.isPending
        ? "스크리닝 게시 완료 · 차트 검증 상태 확인 중…"
        : chartPreparationLabel(status)}
    </p>
  );
}
