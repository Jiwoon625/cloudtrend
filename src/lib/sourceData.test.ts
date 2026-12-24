import ExcelJS from "exceljs";
import { parseManualMarketData } from "./engine/manualDataset";
import { describe, expect, it, vi } from "vitest";

import {
  CANONICAL_SOURCE_COLUMNS,
  OPTIONAL_SOURCE_COLUMNS,
  SOURCE_MAX_FILE_BYTES,
  compareSourceRows,
  parseDelimitedRows,
  validateSourceBlob,
  validateSourceBytes,
  validateSourceText,
} from "./sourceData";

const CSV = `종목코드,종목명,시장,일자,시가,고가,저가,종가,거래량,거래대금,외국인순매수
005930,삼성전자,KOSPI,2026-09-09,70000,72000,69500,71000,100,7100000,500000
KOSPI,코스피,INDEX,2026-09-09,2600,2620,2590,2610,0,0,
`;

describe("CloudTrend source validation", () => {
  it("normalizes a CSV and creates deterministic hashes", async () => {
    const first = await validateSourceText(CSV, "today.csv");
    const second = await validateSourceText(CSV, "renamed.csv");
    expect(first.valid).toBe(true);
    expect(first.stats).toMatchObject({
      rowCount: 2,
      symbolCount: 2,
      stockCount: 1,
      indexCount: 1,
    });
    expect(first.rows[0]).toMatchObject({ symbol: "005930", date: "2026-09-09", sector: "SEMI" });
    expect(first.dataHash).toBe(second.dataHash);
    expect(first.fileHash).toBe(second.fileHash);
    expect(first.canonicalCsv).toContain("foreignNetBuyValue");
  });

  it("keeps commas and newlines inside quoted CSV cells", () => {
    expect(parseDelimitedRows('symbol,name,date,close\n1,"A, Inc.",20260909,10')).toEqual([
      ["symbol", "name", "date", "close"],
      ["1", "A, Inc.", "20260909", "10"],
    ]);
    expect(parseDelimitedRows('symbol,name,date,close\n1,"two\nlines",20260909,10')[1]?.[1]).toBe(
      "two\nlines",
    );
  });

  it("deduplicates identical rows and rejects conflicting duplicate keys", async () => {
    const identical = await validateSourceText(
      `${CSV}005930,삼성전자,KOSPI,2026-09-09,70000,72000,69500,71000,100,7100000,500000\n`,
    );
    expect(identical.valid).toBe(true);
    expect(identical.stats.duplicateRowCount).toBe(1);

    const conflict = await validateSourceText(
      `${CSV}005930,삼성전자,KOSPI,2026-09-09,70000,73000,69500,72000,100,7200000,500000\n`,
    );
    expect(conflict.valid).toBe(false);
    expect(conflict.errors.some((error) => error.code === "DUPLICATE_CONFLICT")).toBe(true);
  });

  it("rejects invalid dates and invalid OHLC", async () => {
    const result = await validateSourceText(
      "symbol,date,open,high,low,close\n005930,2026-02-30,100,90,80,110\n",
    );
    expect(result.valid).toBe(false);
    expect(result.errors.map((error) => error.code)).toEqual(
      expect.arrayContaining(["INVALID_DATE", "INVALID_OHLC"]),
    );
  });

  it("flattens nested JSON bars", async () => {
    const json = JSON.stringify([
      {
        symbol: "005930",
        name: "삼성전자",
        market: "KOSPI",
        bars: [{ date: "20260909", open: 10, high: 12, low: 9, close: 11, volume: 2 }],
      },
    ]);
    const result = await validateSourceText(json, "source.json");
    expect(result.valid).toBe(true);
    expect(result.rows[0]).toMatchObject({ symbol: "005930", date: "2026-09-09", close: "11" });
  });

  it("stops immediately when an uploaded file exceeds 45MB", async () => {
    const arrayBuffer = vi.fn(async () => {
      throw new Error("oversized file should not be read");
    });
    const blob = {
      size: SOURCE_MAX_FILE_BYTES + 1,
      type: "text/csv",
      arrayBuffer,
    } as unknown as Blob;

    const result = await validateSourceBlob(blob, "oversized.csv");

    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      { code: "FILE_TOO_LARGE", message: "파일 1개 크기는 45MB 이하여야 합니다." },
    ]);
    expect(result.rows).toEqual([]);
    expect(result.columns).toEqual([]);
  });

  it("reads the first worksheet of an XLSX file", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("data");
    sheet.addRow(["symbol", "name", "market", "date", "open", "high", "low", "close", "volume"]);
    sheet.addRow(["005930", "삼성전자", "KOSPI", "2026-09-09", 10, 12, 9, 11, 2]);
    const buffer = await workbook.xlsx.writeBuffer();
    const result = await validateSourceBytes({
      bytes: new Uint8Array(buffer),
      filename: "source.xlsx",
    });
    expect(result.valid).toBe(true);
    expect(result.format).toBe("xlsx");
    expect(result.rows[0]?.symbol).toBe("005930");
  });

  it("preserves the Toss+KRX extended contract and reports header-only columns", async () => {
    const result = await validateSourceText(
      `symbol,name,market,securityType,date,open,high,low,close,volume,tradingValue,sectorCode,listedShares,shortSellingVolume,lendingBalanceQuantity,priceSource
005930,삼성전자,KOSPI,STOCK,2026-09-09,10,12,9,11,2,22,SEMI,1000,,,TOSS
`,
      "extended.csv",
    );
    expect(result.valid).toBe(true);
    expect(result.rows[0]).toMatchObject({
      type: "STOCK",
      sector: "SEMI",
      listedShares: "1000",
      priceSource: "TOSS",
    });
    expect(result.canonicalCsv).toContain("shortSellingVolume");
    expect(result.stats.completelyEmptyColumns).toEqual(
      expect.arrayContaining(["shortSellingVolume", "lendingBalanceQuantity"]),
    );
    expect(result.stats.columnNonEmptyRates["listedShares"]).toBe(1);
  });

  it("reports identical and conflicting overlap separately", async () => {
    const existing = await validateSourceText(CSV);
    const incoming = await validateSourceText(
      `symbol,name,market,date,open,high,low,close,volume
005930,삼성전자,KOSPI,2026-09-09,70000,72000,69500,71000,100
005930,삼성전자,KOSPI,2026-09-10,71000,73000,70000,72500,200
`,
    );
    const overlap = compareSourceRows(incoming.rows, [{ sourceId: "old", rows: existing.rows }]);
    expect(overlap).toMatchObject({ incomingRows: 2, newRows: 1, conflictingRows: 1 });
  });
});

describe("v7 CSV column diet optional schema compatibility", () => {
  // collectors/drive_history_v7/provider.py가 개별종목 v7 CSV에서 더 이상 출력하지 않는 39개 컬럼.
  const LEGACY_OPTIONAL_HEADER =
    "programTradeSource,cfdBuyBalanceQuantity,cfdBuyBalanceRate,cfdSellBalanceQuantity,cfdSellBalanceRate," +
    "individualBuyVolume,individualSellVolume,individualNetBuyVolume,individualNetBuyValue,foreignBuyVolume,foreignSellVolume," +
    "foreignHoldingQuantity,foreignHoldingLimitQuantity,foreignHoldingRate,foreignHoldingRatePct," +
    "institutionBuyVolume,institutionSellVolume,otherCorporationBuyVolume,otherCorporationSellVolume," +
    "otherCorporationNetBuyVolume,otherCorporationNetBuyValue,financialInvestmentNetBuyVolume,insuranceNetBuyVolume," +
    "trustNetBuyVolume,privateEquityFundNetBuyVolume,bankNetBuyVolume,otherFinancialInstitutionNetBuyVolume," +
    "pensionFundNetBuyVolume,investorUpdatedAt,investorValueSource,investorVolumeSource,shortSellingVolume," +
    "shortSellingAmount,shortSellingAmountRate,shortUpdatedAt,lendingExecutionQuantity,lendingRepaymentQuantity," +
    "lendingBalanceAmount,lendingUpdatedAt";
  const DIET_KEPT_HEADER =
    "symbol,name,market,securityType,date,open,high,low,close,volume,foreignNetBuyVolume,institutionNetBuyVolume," +
    "shortSellingVolumeRate,lendingBalanceQuantity,priceSource,tradingValue,tradingValueSource,marketCap,listedShares," +
    "marketCapSource,foreignNetBuyValue,institutionNetBuyValue,krxTradingValue,krxMarketCap,krxListedShares,krxVolume";
  const DIET_KEPT_ROW =
    "000100,유한양행,KOSPI,STOCK,2026-12-23,100,110,90,100,1000,10,20,1.5,500,TOSS_ADJUSTED_CANDLE,100000,KRX_STOCK," +
    "1000000,10000,KRX_STOCK,3000,4000,100000,1000000,10000,1000";

  it("keeps the 39 pruned columns in the canonical schema only as optional", () => {
    expect(OPTIONAL_SOURCE_COLUMNS).toHaveLength(39);
    expect(new Set(OPTIONAL_SOURCE_COLUMNS).size).toBe(39);
    expect(LEGACY_OPTIONAL_HEADER.split(",")).toEqual([...OPTIONAL_SOURCE_COLUMNS]);
    const canonical = new Set<string>(CANONICAL_SOURCE_COLUMNS);
    for (const column of OPTIONAL_SOURCE_COLUMNS) expect(canonical.has(column)).toBe(true);
    // 엔진(priorityScoreV8 등)·수급 금액·KRX 병합이 실제로 읽는 컬럼은 하나도 제외 대상이 아니다.
    const engineColumns = [
      "shortSellingVolumeRate",
      "lendingBalanceQuantity",
      "foreignNetBuyVolume",
      "institutionNetBuyVolume",
      "foreignNetBuyValue",
      "institutionNetBuyValue",
      "tradingValue",
      "tradingValueSource",
      "marketCap",
      "listedShares",
      "marketCapSource",
      "priceSource",
      "krxMarketCap",
      "krxListedShares",
      "krxTradingValue",
      "krxVolume",
      "etfTradingValue",
      "etfNav",
      "etfMarketCap",
      "etfNetAssetTotalAmount",
      "etfListedUnits",
      "etfUnderlyingIndexClose",
      "etfUnderlyingIndexName",
    ];
    for (const column of engineColumns) expect(OPTIONAL_SOURCE_COLUMNS).not.toContain(column);
  });

  it("accepts the diet CSV and the legacy 65-column CSV with the same kept fields", async () => {
    const diet = await validateSourceText(`${DIET_KEPT_HEADER}\n${DIET_KEPT_ROW}\n`, "diet.csv");
    const legacyBlank = await validateSourceText(
      `${DIET_KEPT_HEADER},${LEGACY_OPTIONAL_HEADER}\n${DIET_KEPT_ROW},${",".repeat(38)}\n`,
      "legacy.csv",
    );
    expect(diet.valid, JSON.stringify(diet.errors)).toBe(true);
    expect(legacyBlank.valid, JSON.stringify(legacyBlank.errors)).toBe(true);
    expect(diet.warnings.map((w) => w.code)).not.toContain("MISSING_RECOMMENDED_COLUMN");
    expect(diet.columns).toHaveLength(26);
    expect(legacyBlank.columns).toHaveLength(65);
    // 값이 빈 legacy 65컬럼과 신규 26컬럼은 canonical 행·dataHash가 동일하다.
    expect(legacyBlank.rows).toEqual(diet.rows);
    expect(legacyBlank.dataHash).toBe(diet.dataHash);
    expect(diet.canonicalCsv).toContain("shortSellingVolume,");
    expect(diet.rows[0]).toMatchObject({
      type: "STOCK",
      shortSellingVolumeRate: "1.5",
      lendingBalanceQuantity: "500",
      foreignNetBuyVolume: "10",
      institutionNetBuyVolume: "20",
      krxListedShares: "10000",
    });
  });

  it("preserves optional values when a legacy CSV still carries them", async () => {
    const optionalValues: string[] = Array.from({ length: 39 }, (_, index) =>
      index === 0 ? "" : "1",
    );
    optionalValues[31] = "10"; // shortSellingVolume
    const legacy = await validateSourceText(
      `${DIET_KEPT_HEADER},${LEGACY_OPTIONAL_HEADER}\n${DIET_KEPT_ROW},${optionalValues.join(",")}\n`,
      "legacy-values.csv",
    );
    expect(legacy.valid, JSON.stringify(legacy.errors)).toBe(true);
    expect(legacy.rows[0]).toMatchObject({
      shortSellingVolume: "10",
      shortSellingVolumeRate: "1.5",
    });
  });
});

describe("missing-close upload observations", () => {
  it.each(["", "0"])("retains a legitimate close '%s' from uploaded CSV bytes", async (close) => {
    const result = await validateSourceBlob(
      new Blob([
        `symbol,date,market,open,high,low,close,volume\n005930,2026-10-14,KOSPI,100,110,90,${close},1000\n`,
      ]),
      "observed.csv",
    );
    expect(result.valid, JSON.stringify(result.errors)).toBe(true);
    expect(result.rows[0]).toMatchObject({
      symbol: "005930",
      close: "0",
      open: "100",
      volume: "1000",
    });
  });
});

const observation = {
  symbol: "005930",
  market: "KOSPI",
  date: "2026-10-14",
  open: 100,
  high: 110,
  low: 90,
  close: null,
  volume: 1000,
};

describe("canonical observation safety", () => {
  it.each(["csv", "streaming-csv", "json", "xlsx"])(
    "retains missing-close observations through %s upload bytes",
    async (format) => {
      const rows = [observation, { ...observation, symbol: "069500", market: "ETF", type: "ETF" }];
      let bytes: Uint8Array;
      if (format === "xlsx") {
        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet("data");
        const columns = [...Object.keys(observation), "type"];
        sheet.addRow(columns);
        for (const row of rows)
          sheet.addRow(columns.map((column) => (row as Record<string, unknown>)[column]));
        bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
      } else if (format === "json") bytes = new TextEncoder().encode(JSON.stringify(rows));
      else
        bytes = new TextEncoder().encode(
          "symbol,market,date,open,high,low,close,volume,type\n005930,KOSPI,2026-10-14,100,110,90,,1000,STOCK\n069500,ETF,2026-10-14,100,110,90,,1000,ETF\n",
        );
      const validation = await validateSourceBytes({
        bytes,
        filename: `source.${format === "streaming-csv" ? "csv" : format}`,
        streamingCsv: format === "streaming-csv",
      });
      expect(validation.valid, JSON.stringify(validation.errors)).toBe(true);
      expect(validation.rows.map((row) => row.close)).toEqual(["0", "0"]);
      expect(
        validation.warnings.filter((issue) => issue.code === "MISSING_CLOSE_OBSERVATION"),
      ).toHaveLength(2);
      const dataset = parseManualMarketData(validation.canonicalCsv, {
        allowIncompleteIndex: true,
      }).dataset;
      for (const symbol of ["005930", "069500"]) {
        expect(dataset.bars[symbol]).toEqual([]);
        expect(dataset.observedBars![symbol]![0]).toMatchObject({
          open: 100,
          close: 0,
          volume: 1000,
          openObserved: true,
          volumeObserved: true,
        });
      }
      const again = await validateSourceText(validation.canonicalCsv);
      expect(again.valid).toBe(true);
      expect(again.dataHash).toBe(validation.dataHash);
    },
  );

  it("accepts omitted close columns for domestic observations while preserving missing execution evidence", async () => {
    const validation = await validateSourceText(
      "symbol,market,date,high,low\n005930,KOSPI,2026-10-14,110,90\n",
    );
    expect(validation.valid).toBe(true);
    expect(validation.rows[0]).toMatchObject({ open: "", volume: "", close: "0" });
    const dataset = parseManualMarketData(validation.canonicalCsv, {
      allowIncompleteIndex: true,
    }).dataset;
    expect(dataset.observedBars!["005930"]![0]).toMatchObject({
      openObserved: false,
      volumeObserved: false,
      close: 0,
    });
    expect(dataset.bars["005930"]).toEqual([]);
  });

  it.each([
    { close: "garbage" },
    { close: -1 },
    { close: "Infinity" },
    { open: -1 },
    { open: "bad" },
    { high: 99 },
    { low: 101 },
    { high: 80, low: 90 },
    { high: 0 },
    { low: 0 },
    { volume: -1 },
    { volume: "bad" },
    { tradingValue: -1 },
    { marketCap: -1 },
    { date: "2026-02-30" },
    { symbol: "" },
  ])("rejects malformed or contradictory observation %j", async (bad) => {
    const validation = await validateSourceText(
      JSON.stringify([{ ...observation, ...bad }]),
      "source.json",
    );
    expect(validation.valid).toBe(false);
    expect(validation.rows).toEqual([]);
    expect(validation.errors.length).toBeGreaterThan(0);
  });

  it.each([
    { symbol: "KOSPI", market: "INDEX", type: "INDEX" },
    { symbol: "SPY", market: "NYSE", type: "ETF" },
    { symbol: "AAPL", market: "NASDAQ", type: "STOCK" },
    { symbol: "UNKNOWN", market: "", type: "STOCK" },
  ])(
    "does not relax positive-close validation outside recognized domestic observations: %j",
    async (instrument) => {
      for (const close of [null, 0]) {
        const validation = await validateSourceText(
          JSON.stringify([{ ...observation, ...instrument, close }]),
          "source.json",
        );
        expect(validation.valid).toBe(false);
        expect(validation.rows).toEqual([]);
      }
    },
  );

  it("retains observed zero volume without turning it into liquidity", async () => {
    const validation = await validateSourceText(
      JSON.stringify([{ ...observation, volume: 0 }]),
      "source.json",
    );
    expect(validation.valid).toBe(true);
    const dataset = parseManualMarketData(validation.canonicalCsv, {
      allowIncompleteIndex: true,
    }).dataset;
    expect(dataset.observedBars!["005930"]![0]).toMatchObject({ volume: 0, volumeObserved: true });
    expect(dataset.liquidSymbolCountsByDate![observation.date]).toBe(0);
  });
});
