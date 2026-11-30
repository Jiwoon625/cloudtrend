import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
const state = vi.hoisted(() => ({ status: "PREPARING", pending: false, error: false }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data: { status: state.status },
    isPending: state.pending,
    isError: state.error,
  }),
}));
vi.mock("@/lib/instrumentChartCache", () => ({
  useInstrumentChartOwner: () => ({ owner: "owner" }),
}));
vi.mock("@/lib/cloud", () => ({ supabase: {}, userId: vi.fn() }));
vi.mock("@/lib/instrumentCharts.functions", () => ({ getChartPreparationStatusServer: vi.fn() }));
import { ChartPreparationNotice } from "../src/components/ChartPreparationNotice";
test.each([
  ["PREPARING", "차트 준비·검증 중"],
  ["INCOMPLETE", "차트 검증 미완료"],
  ["UNKNOWN", "차트 검증 상태를 확인하지 못했습니다"],
  ["COMPLETED_VERIFIED", "전체 차트 검증 완료"],
])("%s has a distinct visible status", (status, label) => {
  state.status = status;
  const html = renderToStaticMarkup(
    createElement(ChartPreparationNotice, {
      identity: { inputFingerprint: "a".repeat(64), resultDigest: "b".repeat(64) },
    }),
  );
  expect(html).toContain(label);
  expect(html).toContain('role="status"');
  if (status !== "COMPLETED_VERIFIED") expect(html).not.toContain("전체 차트 검증 완료");
});

test("a failed refresh cannot reuse an old completed label", () => {
  state.status = "COMPLETED_VERIFIED";
  state.error = true;
  try {
    const html = renderToStaticMarkup(
      createElement(ChartPreparationNotice, {
        identity: { inputFingerprint: "a".repeat(64), resultDigest: "b".repeat(64) },
      }),
    );
    expect(html).toContain("차트 검증 상태를 확인하지 못했습니다");
    expect(html).not.toContain("전체 차트 검증 완료");
  } finally {
    state.error = false;
  }
});
