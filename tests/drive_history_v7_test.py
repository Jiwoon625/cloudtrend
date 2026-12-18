import hashlib, importlib.util, io, json, os, re, sys, tempfile, unittest, urllib.error, zipfile
from pathlib import Path
from unittest.mock import patch
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'collectors'/'drive_history_v7'))
import history as h
from collector import incremental_plan,review_adjusted_corrections,run_lock,collect,MIN_ADJUSTED_REFRESH
spec=importlib.util.spec_from_file_location('v7transfer',ROOT/'scripts'/'drive-history-transfer.py');transport=importlib.util.module_from_spec(spec);spec.loader.exec_module(transport)

class FakeDrive:
    def __init__(self,objects):self.objects=objects
    def download(self,key):return self.objects[key]

class Contracts(unittest.TestCase):
    def test_adjusted_refresh_windows_the_full_indicator_span(self):
        sessions=[f'2026-{m:02d}-{d:02d}' for m in range(1,7) for d in range(1,29)][:130]
        plans={p['symbol']:p for p in incremental_plan(
            {'000001':set(sessions),'000002':set(sessions)},['000001','000002'],sessions,
            overlap=1,refresh_symbols=['000002'],refresh_overlap=MIN_ADJUSTED_REFRESH)}
        self.assertEqual(plans['000001']['providerSessions'],1);self.assertFalse(plans['000001']['adjustedRefresh'])
        self.assertEqual(plans['000002']['providerSessions'],MIN_ADJUSTED_REFRESH);self.assertTrue(plans['000002']['adjustedRefresh'])
        self.assertEqual(plans['000002']['start'],sessions[-MIN_ADJUSTED_REFRESH])
        with self.assertRaisesRegex(ValueError,'window must exceed'):
            incremental_plan({'000001':set(sessions)},['000001'],sessions,overlap=5,
                             refresh_symbols=['000001'],refresh_overlap=5)
        with self.assertRaisesRegex(ValueError,'configured universe'):
            incremental_plan({'000001':set(sessions)},['000001'],sessions,overlap=5,
                             refresh_symbols=['999999'])
        with self.assertRaisesRegex(ValueError,'Duplicate'):
            incremental_plan({'000001':set(sessions)},['000001'],sessions,overlap=5,
                             refresh_symbols=['000001','000001'])

    def test_restatement_leaves_quarantine_only_when_covered(self):
        sessions=[f'2026-{m:02d}-{d:02d}' for m in range(1,7) for d in range(1,29)][:130]
        plans=incremental_plan({'000001':set(sessions),'000002':set(sessions)},['000001','000002'],sessions,
                               overlap=1,refresh_symbols=['000002'],refresh_overlap=MIN_ADJUSTED_REFRESH)
        pair={'symbol':'000002','date':sessions[-3],'field':'close','before':'100','after':'50','provider':'TOSS_ADJUSTED_CANDLE'}
        collected={'000002':sessions[-MIN_ADJUSTED_REFRESH:]}
        accepted=review_adjusted_corrections([pair],plans,collected_dates=collected)
        self.assertTrue(accepted['accepted']);self.assertEqual(accepted['detectedCount'],1)
        self.assertEqual(accepted['windowSessions'],MIN_ADJUSTED_REFRESH)
        self.assertEqual(accepted['coverageSessions'],MIN_ADJUSTED_REFRESH)
        # The plan alone is not proof: without collected-date evidence, or with a
        # truncated refresh (e.g. a checkpoint lost to a full /tmp), never accept.
        unverified=review_adjusted_corrections([pair],plans)
        self.assertFalse(unverified['accepted'])
        self.assertEqual(unverified['rejected'][0]['reason'],'REFRESH_COVERAGE_UNVERIFIED')
        truncated=review_adjusted_corrections(
            [pair],plans,collected_dates={'000002':sessions[-MIN_ADJUSTED_REFRESH:-1]})
        self.assertFalse(truncated['accepted'])
        self.assertEqual(truncated['rejected'][0]['reason'],'REFRESH_COVERAGE_INCOMPLETE')
        self.assertEqual(truncated['rejected'][0]['missingCount'],1)
        self.assertEqual(truncated['coverageSessions'],MIN_ADJUSTED_REFRESH-1)
        unscoped=review_adjusted_corrections([{**pair,'symbol':'000001'}],plans)
        self.assertFalse(unscoped['accepted']);self.assertEqual(unscoped['rejected'][0]['reason'],'NO_ADJUSTED_REFRESH_WINDOW')
        unproven=review_adjusted_corrections([{**pair,'provider':'TOSS_RAW_CANDLE'}],plans)
        self.assertFalse(unproven['accepted']);self.assertEqual(unproven['reason'],'UNCOVERED_PRICE_RESTATEMENT')
        outside=review_adjusted_corrections([{**pair,'date':sessions[-MIN_ADJUSTED_REFRESH-1]}],plans)
        self.assertFalse(outside['accepted']);self.assertEqual(outside['rejected'][0]['reason'],'RESTATEMENT_OUTSIDE_REFRESH_WINDOW')
        short=review_adjusted_corrections([pair],incremental_plan(
            {'000002':set(sessions)},['000002'],sessions,overlap=1,refresh_symbols=['000002'],refresh_overlap=60))
        self.assertFalse(short['accepted']);self.assertEqual(short['rejected'][0]['reason'],'REFRESH_WINDOW_TOO_SHORT')
        # A claimed 120-session window over a shorter actual history is still too short.
        young=review_adjusted_corrections([pair],incremental_plan(
            {'000002':set(sessions[20:])},['000002'],sessions,overlap=1,
            refresh_symbols=['000002'],refresh_overlap=MIN_ADJUSTED_REFRESH),
            collected_dates=collected)
        self.assertFalse(young['accepted']);self.assertEqual(young['rejected'][0]['reason'],'REFRESH_WINDOW_TOO_SHORT')
        # An old gap pulls plan start before the window; a restatement in that gap span
        # is outside the refreshed window even though it is after plan start.
        gapped=incremental_plan({'000002':set(sessions)-{sessions[5]}},['000002'],sessions,overlap=1,
                                refresh_symbols=['000002'],refresh_overlap=MIN_ADJUSTED_REFRESH)
        self.assertEqual(gapped[0]['start'],sessions[5])
        early=review_adjusted_corrections([{**pair,'date':sessions[5]}],gapped,collected_dates=collected)
        self.assertFalse(early['accepted'])
        self.assertEqual(early['rejected'][0]['reason'],'RESTATEMENT_OUTSIDE_REFRESH_WINDOW')
        self.assertFalse(review_adjusted_corrections([],plans)['accepted'])

    def test_gaps_are_not_recent_three_calendar_days(self):
        sessions=['2026-11-02','2026-11-03','2026-11-04','2026-11-05','2026-11-06']
        p=incremental_plan({'000001':{'2026-11-02','2026-11-05'}},['000001'],sessions,overlap=1)[0]
        self.assertEqual(p['missingSessions'],['2026-11-03','2026-11-04','2026-11-06']);self.assertEqual(p['start'],'2026-11-03')
    def test_excluded_symbols_mirror_lifecycle_registry_and_notebook(self):
        excluded=json.loads((ROOT/'collectors'/'drive_history_v7'/'kr_excluded_symbols.json').read_text())
        registry=(ROOT/'src'/'lib'/'krEtfLifecycle.ts').read_text()
        lifecycle=sorted(re.findall(r'symbol: "([0-9A-Z]{6})"',registry))
        self.assertEqual(excluded,lifecycle)
        notebook=json.loads((ROOT/'collectors'/'drive_history_v7'/'CloudTrend_Drive_History_Collector_v7.ipynb').read_text())
        code='\n'.join(''.join(c['source']) for c in notebook['cells'] if c['cell_type']=='code')
        self.assertIn(f'EXCLUDED_SYMBOLS = {excluded!r}',code)
        builder=(ROOT/'collectors'/'drive_history_v7'/'build_notebook.py').read_text()
        self.assertIn('kr_excluded_symbols.json',builder)
    def test_new_unreviewed_symbol_is_not_automatically_included(self):
        with self.assertRaisesRegex(ValueError,'bootstrap'):incremental_plan({},['000001'],['2026-11-06'])
    def test_run_lock_and_release_on_interruption(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(InterruptedError):
                with run_lock(d):
                    with self.assertRaises(RuntimeError):
                        with run_lock(d):pass
                    raise InterruptedError()
            with run_lock(d):pass
    def test_path_traversal(self):
        for p in ['../x','/x','objects/../../x','objects\\x','objects//x']:
            with self.assertRaises(ValueError):h.safe_member(p)
    def test_hash_mismatch(self):
        with self.assertRaises(ValueError):h.checked(b'data',{'bytes':4,'sha256':'0'*64})
    def test_private_drive_requires_refresh_credentials(self):
        with patch.dict(os.environ,{'GOOGLE_DRIVE_CREDENTIALS_JSON':'{}'},clear=True):
            with self.assertRaises(ValueError):h.Drive()
    def test_expired_access_token_is_refreshed_once(self):
        d=h.Drive({'type':'authorized_user'});d.token='expired';d.until=float('inf')
        class Response(io.BytesIO):
            def __enter__(self):return self
            def __exit__(self,*args):self.close()
        def refresh():d.token='new';d.until=float('inf')
        with patch.object(d,'refresh',side_effect=refresh) as refreshed,patch('urllib.request.urlopen',side_effect=[urllib.error.HTTPError('url',401,'expired',{},None),Response(b'ok')]):
            self.assertEqual(d.download('abcdefghijk'),b'ok');self.assertEqual(refreshed.call_count,1)
    def test_incomplete_run_does_not_prepare_inputs(self):
        raw=json.dumps({'version':'drive-history-collector-v7.0-preview','complete':False}).encode()
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(ValueError,'incomplete'):transport.prepare_run(FakeDrive({'m':raw}),'m',h.sha(raw),tmp)
    def delta_manifest(self,names):
        b=io.BytesIO();raw=b'symbol,date,close\n000001,2026-11-06,10\n'
        with zipfile.ZipFile(b,'w') as z:
            for name in names:z.writestr(name,raw)
        m={'version':'drive-history-collector-v7.0-preview','complete':True,'history_backend':'drive','baselineSha256':h.BASELINE_SHA,'parentManifestSha256':h.BASELINE_SHA,'missingSymbols':[],'missingIndexSymbols':[],'missingSymbolCount':0,'correctionCount':0,
           'files':[{'name':'delta.zip','bytes':len(b.getvalue()),'sha256':h.sha(b.getvalue()),'fileId':'z'}],
           'deltaMembers':[{'name':n,'bytes':len(raw),'sha256':h.sha(raw)} for n in names]}
        return json.dumps(m).encode(),b.getvalue()
    def test_duplicate_package_member(self):
        raw,z=self.delta_manifest(['a.csv','a.csv'])
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ValueError):transport.prepare_run(FakeDrive({'m':raw,'z':z}),'m',h.sha(raw),tmp)
    def test_missing_package(self):
        raw,z=self.delta_manifest(['a.csv'])
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(KeyError):transport.prepare_run(FakeDrive({'m':raw}),'m',h.sha(raw),tmp)
    def test_delta_prepare_rechecks_hash_on_every_resume(self):
        raw,z=self.delta_manifest(['a.csv'])
        with tempfile.TemporaryDirectory() as tmp:
            drive=FakeDrive({'m':raw,'z':z});transport.prepare_run(drive,'m',h.sha(raw),tmp)
            transport.prepare_run(drive,'m',h.sha(raw),tmp)
            drive.objects['z']=z+b'changed'
            with self.assertRaises(ValueError):transport.prepare_run(drive,'m',h.sha(raw),tmp)

if __name__=='__main__':unittest.main()

class CollectorFlow(unittest.TestCase):
    def test_normal_restart_interruption_missing_date_price_and_publication_lag(self):
        import pandas as pd
        import provider as p
        from contextlib import ExitStack
        sessions=['2026-11-04','2026-11-05','2026-11-06'];calls=[];mode={'value':'interrupt'}
        def price(symbol,dates):
            return pd.DataFrame([{'symbol':symbol,'name':symbol,'market':'KOSPI','securityType':'STOCK','date':d,'open':10,'high':10,'low':10,'close':10,'volume':100,'marketCap':1000} for d in dates])
        def candles(symbol,count,is_index=False):return price(symbol,sessions)
        def build(symbol):
            calls.append(symbol)
            if symbol=='000002' and mode['value']=='interrupt':raise KeyboardInterrupt()
            dates=sessions if mode['value']!='date-gap' else [sessions[0],sessions[-1]]
            f=price(symbol,dates)
            if mode['value']=='price-missing' and symbol=='000002':f=f[f.date!=sessions[-1]]
            return f
        def official(market,day):
            empty=mode['value']=='pending' and day==sessions[-1]
            p._OFFICIAL_QA.append({'date':day,'market':market,'rawRows':0 if empty else 2,'usableRows':0 if empty else 2,'status':'empty_unconfirmed' if empty else 'received'})
            return pd.DataFrame() if empty else pd.DataFrame([{'close':10}])
        with tempfile.TemporaryDirectory() as temp,ExitStack() as stack:
            root=Path(temp); baseline=root/'baseline';baseline.mkdir()
            old=price('000001',sessions[:1]);old=pd.concat([old,price('000002',sessions[:1])]);old.to_csv(baseline/'old.csv',index=False)
            previous={'requestedSymbols':['000001','000002']}
            manifest={'sources':[{'member':'old.csv','sha256':'0'*64,'sourceRecord':{'validation_result':{'krPublication':{'manifestText':json.dumps(previous)}}}}]}
            for key,value in {'TossClient':lambda:object(),'validate_toss_openapi':lambda strict:None,'get_candles_frame':candles,'build_symbol_frame':build,
                'official_day':official,'official_symbol_frame':lambda *a:pd.DataFrame(), '_completion_quality':lambda *a:{'ok':True},
                'get_market_investor_flow_frame':lambda *a:pd.DataFrame()}.items():stack.enter_context(patch.object(p,key,value))
            stack.enter_context(patch.dict(os.environ,{'TOSS_CLIENT_ID':'test','TOSS_CLIENT_SECRET':'test'}))
            with self.assertRaises(KeyboardInterrupt):collect(baseline,manifest,root,cutoff=sessions[-1],run_id='resume001')
            self.assertTrue((root/'runs'/'resume001'/'checkpoints'/'000001.csv').exists())
            mode['value']='ok';p._OFFICIAL_QA=[]
            done=collect(baseline,manifest,root,cutoff=sessions[-1],run_id='resume001');self.assertTrue(done['complete'])
            self.assertEqual(calls.count('000001'),1)
            before=len(calls);self.assertEqual(collect(baseline,manifest,root,cutoff=sessions[-1],run_id='resume001'),done);self.assertEqual(len(calls),before)
            mode['value']='date-gap';p._OFFICIAL_QA=[]
            broken=collect(baseline,manifest,root,cutoff=sessions[-1],run_id='dategap01');self.assertFalse(broken['complete']);self.assertEqual(broken['missingSymbolCount'],2)
            mode['value']='price-missing';p._OFFICIAL_QA=[]
            excluded=collect(baseline,manifest,root,cutoff=sessions[-1],run_id='missing01');self.assertTrue(excluded['complete']);self.assertEqual(excluded['requestedSymbols'],['000001']);self.assertEqual(excluded['missingPriceExcludedSymbols'][0]['symbol'],'000002')
            mode['value']='pending';p._OFFICIAL_QA=[]
            pending=collect(baseline,manifest,root,cutoff=sessions[-1],run_id='pending01');self.assertEqual(pending['krxPublicationEvidence']['phase'],'PRELIMINARY')
            # A completed run must not silently satisfy a later refresh request.
            with self.assertRaisesRegex(ValueError,'different collection parameters|different parameters'):
                collect(baseline,manifest,root,cutoff=sessions[-1],run_id='resume001',refresh_symbols=['000002'])
            # A refresh whose actual coverage cannot reach 120 sessions stays incomplete.
            mode['value']='ok';p._OFFICIAL_QA=[]
            short_refresh=collect(baseline,manifest,root,cutoff=sessions[-1],run_id='refresh01',refresh_symbols=['000002'])
            self.assertFalse(short_refresh['complete'])
            self.assertEqual(short_refresh['adjustedRefreshFailures'][0]['reason'],'REFRESH_COVERAGE_INCOMPLETE')
            self.assertFalse(short_refresh['correctionReview']['accepted'])
            # A price-excluded refresh target is a failure, not a silent exclusion.
            mode['value']='price-missing';p._OFFICIAL_QA=[]
            excluded_refresh=collect(baseline,manifest,root,cutoff=sessions[-1],run_id='refresh02',refresh_symbols=['000002'])
            self.assertFalse(excluded_refresh['complete'])
            self.assertEqual(excluded_refresh['adjustedRefreshFailures'][0]['reason'],'REFRESH_TARGET_PRICE_EXCLUDED')


class DataGoKrProvider(unittest.TestCase):
    """공공데이터포털 시세정보 V3 어댑터 — 기존 KRX 정규화 계약과 스위치 검증."""
    def setUp(self):
        import provider as p
        self.p=p
        self._saved={k:os.environ.get(k) for k in ('OFFICIAL_PRICE_PROVIDER','DATA_GO_KR_SERVICE_KEY','KRX_OPENAPI_KEY','CLOUDTREND_STATE_ROOT')}
        self._saved_globals={k:getattr(self.p,k) for k in ('OUTPUT_ROOT','REFRESH_CACHE') if hasattr(self.p,k)}
        for k in ('OUTPUT_ROOT','REFRESH_CACHE'):
            if hasattr(self.p,k):delattr(self.p,k)
        self._reset()
    def tearDown(self):
        p=self.p
        if getattr(p,'_OFFICIAL_DB',None) is not None:
            try:p._OFFICIAL_DB.close()
            except Exception:pass
        for k,v in self._saved.items():
            if v is None:os.environ.pop(k,None)
            else:os.environ[k]=v
        for k in ('OUTPUT_ROOT','REFRESH_CACHE'):
            if hasattr(p,k):delattr(p,k)
        for k,v in self._saved_globals.items():setattr(p,k,v)
        self._reset()
    def _reset(self):
        p=self.p
        p._OFFICIAL_CLIENT=None;p._OFFICIAL_DB=None;p._OFFICIAL_LOADED.clear();p._OFFICIAL_FAILURE=None;p._OFFICIAL_QA.clear()
    @staticmethod
    def dg_stock_row(**over):
        row={'basDt':'20261217','srtnCd':'005930','isinCd':'KR7005930003','itmsNm':'삼성전자','mrktCtg':'KOSPI',
             'clpr':'179000','vs':'5000','fltRt':'2.87','mkp':'180700','hipr':'181000','lopr':'176200',
             'trqu':'17556721','trPrc':'3130572104020','lstgStCnt':'5846278608','mrktTotAmt':'1046483870832000'}
        row.update(over);return row
    @staticmethod
    def krx_stock_row(**over):
        row={'BAS_DD':'20261217','ISU_CD':'005930','ISU_NM':'삼성전자','MKT_NM':'KOSPI','SECT_TP_NM':'',
             'TDD_CLSPRC':'179000','CMPPREVDD_PRC':'5000','FLUC_RT':'2.87','TDD_OPNPRC':'180700','TDD_HGPRC':'181000',
             'TDD_LWPRC':'176200','ACC_TRDVOL':'17556721','ACC_TRDVAL':'3130572104020','MKTCAP':'1046483870832000','LIST_SHRS':'5846278608'}
        row.update(over);return row
    @staticmethod
    def dg_etf_row(**over):
        row={'basDt':'20261217','srtnCd':'0000D0','isinCd':'KR70000D0009','itmsNm':'TIGER 엔비디아미국채커버드콜밸런스(합성)',
             'clpr':'7305','vs':'30','fltRt':'.41','nav':'7292.21','mkp':'7275','hipr':'7350','lopr':'7275',
             'trqu':'43286','trPrc':'316367827','mrktTotAmt':'46752000000','stLstgCnt':'6400000',
             'bssIdxIdxNm':'KEDI 엔비디아미국채30년타겟커버드콜혼합지수(TR)','bssIdxClpr':'1087.961','nPptTotAmt':'46670118569'}
        row.update(over);return row
    @staticmethod
    def krx_etf_row(**over):
        row={'BAS_DD':'20261217','ISU_CD':'0000D0','ISU_NM':'TIGER 엔비디아미국채커버드콜밸런스(합성)','TDD_CLSPRC':'7305',
             'CMPPREVDD_PRC':'30','FLUC_RT':'0.41','NAV':'7292.21','TDD_OPNPRC':'7275','TDD_HGPRC':'7350','TDD_LWPRC':'7275',
             'ACC_TRDVOL':'43286','ACC_TRDVAL':'316367827','MKTCAP':'46752000000','INVSTASST_NETASST_TOTAMT':'46670118569',
             'LIST_SHRS':'6400000','IDX_IND_NM':'KEDI 엔비디아미국채30년타겟커버드콜혼합지수(TR)','OBJ_STKPRC_IDX':'1087.961'}
        row.update(over);return row
    def test_datagokr_normalize_matches_existing_krx_schema(self):
        import pandas as pd
        p=self.p
        krx=p.official_normalize([self.krx_stock_row()],'KOSPI','20261217')
        dg=p.datagokr_normalize([self.dg_stock_row()],'KOSPI','20261217')
        self.assertEqual(list(dg.columns),list(krx.columns))
        cols=[c for c in krx.columns if c!='priceSource']
        self.assertEqual(dg[cols].to_dict('records'),krx[cols].to_dict('records'))
        self.assertEqual(dg.loc[0,'priceSource'],'DATA_GO_KR_UNADJUSTED')
        self.assertEqual(dg.loc[0,'marketCapSource'],'KRX_STOCK')
        # ETF: 3자리 소수 지수값, 영문 포함 6자리 종목코드, 총자산(nPptTotAmt) 필드까지 같은 스키마
        krx_et=p.official_normalize([self.krx_etf_row()],'ETF','20261217')
        dg_et=p.datagokr_normalize([self.dg_etf_row()],'ETF','20261217')
        self.assertEqual(list(dg_et.columns),list(krx_et.columns))
        cols=[c for c in krx_et.columns if c!='priceSource']
        self.assertEqual(dg_et[cols].to_dict('records'),krx_et[cols].to_dict('records'))
        self.assertEqual(float(dg_et.loc[0,'etfUnderlyingIndexClose']),1087.961)
        self.assertEqual(dg_et.loc[0,'etfUnderlyingIndexName'],'KEDI 엔비디아미국채30년타겟커버드콜혼합지수(TR)')
        self.assertEqual(float(dg_et.loc[0,'etfMarketCap']),46752000000)
        self.assertEqual(float(dg_et.loc[0,'etfNetAssetTotalAmount']),46670118569)
        self.assertEqual(float(dg_et.loc[0,'etfListedUnits']),6400000)
        # 0 시총·상장주식수는 기존과 같이 None으로 둔다
        zero=p.datagokr_normalize([self.dg_stock_row(mrktTotAmt='0',lstgStCnt='0')],'KOSPI','20261217')
        self.assertTrue(pd.isna(zero.loc[0,'marketCap']));self.assertTrue(pd.isna(zero.loc[0,'listedShares']))
        self.assertTrue(pd.isna(zero.loc[0,'krxMarketCap']))
    def test_datagokr_normalize_rejects_mismatches(self):
        p=self.p
        with self.assertRaisesRegex(p.OfficialAPIError,'요청일과 응답일 불일치'):
            p.datagokr_normalize([self.dg_stock_row(basDt='20261216')],'KOSPI','20261217')
        # 주식시세정보 응답에 섞인 KONEX·다른 시장 행을 그대로 받지 않는다
        with self.assertRaisesRegex(p.OfficialAPIError,'시장 구분 불일치'):
            p.datagokr_normalize([self.dg_stock_row(mrktCtg='KOSDAQ')],'KOSPI','20261217')
        with self.assertRaisesRegex(p.OfficialAPIError,'시장 구분 불일치'):
            p.datagokr_normalize([self.dg_stock_row(mrktCtg='KONEX')],'KOSPI','20261217')
        with self.assertRaisesRegex(p.OfficialAPIError,'필수 응답 열 누락'):
            row=self.dg_stock_row();row.pop('mrktTotAmt')
            p.datagokr_normalize([row],'KOSPI','20261217')
        with self.assertRaisesRegex(p.OfficialAPIError,'필수 응답 열 누락'):
            row=self.dg_etf_row();row.pop('nPptTotAmt')
            p.datagokr_normalize([row],'ETF','20261217')
        with self.assertRaisesRegex(p.OfficialAPIError,'중복 응답'):
            p.datagokr_normalize([self.dg_stock_row(),self.dg_stock_row()],'KOSPI','20261217')
        with self.assertRaisesRegex(p.OfficialAPIError,'6자리 종목코드'):
            p.datagokr_normalize([self.dg_stock_row(srtnCd='1234567')],'KOSPI','20261217')
        with self.assertRaisesRegex(p.OfficialAPIError,'음수'):
            p.datagokr_normalize([self.dg_stock_row(clpr='-1')],'KOSPI','20261217')
    def _response(self, body, status=200):
        class Response:
            status_code=status
            def json(self):return body
            text=''
        return Response()
    def _body(self, items, total=None, code='00', msg='NORMAL SERVICE.'):
        return {'response':{'header':{'resultCode':code,'resultMsg':msg},
                'body':{'numOfRows':1000,'pageNo':1,'totalCount':len(items) if total is None else total,
                        'items':{'item':items} if items else ''}}}
    def test_datagokr_client_paginates_filters_and_caches(self):
        p=self.p
        rows=[self.dg_stock_row(srtnCd='005930',itmsNm='삼성전자'),self.dg_stock_row(srtnCd='000660',itmsNm='SK하이닉스'),self.dg_stock_row(srtnCd='035420',itmsNm='NAVER')]
        calls=[];pages={1:rows[:2],2:rows[2:]}
        def fake_get(url, params=None, timeout=None, allow_redirects=None):
            calls.append((url,dict(params)))
            return self._response(self._body(pages[params['pageNo']],total=3))
        with tempfile.TemporaryDirectory() as d,patch.object(self.p.requests.Session,'get',side_effect=fake_get),patch.object(self.p.time,'sleep',lambda *a:None):
            client=p.DataGoKrClient('test-key',d,budget=10000)
            got=client.fetch('KOSPI','20261217')
            self.assertEqual([r['srtnCd'] for r in got],['005930','000660','035420'])
            self.assertEqual(len(calls),2)
            url,params=calls[0]
            self.assertEqual(url,'https://apis.data.go.kr/1160100/GetStockSecuritiesInfoService_V3/getStockPriceInfo_V3')
            self.assertEqual(params['mrktCls'],'KOSPI');self.assertEqual(params['basDt'],'20261217')
            self.assertEqual(params['resultType'],'json');self.assertEqual(params['serviceKey'],'test-key')
            self.assertEqual(params['numOfRows'],1000)
            cache=Path(d)/'cache_datagokr'/'KOSPI'/'20261217.json'
            self.assertTrue(cache.exists());self.assertNotIn('test-key',cache.read_text())
            # 캐시 적중 시 네트워크를 다시 호출하지 않는다
            self.assertEqual(len(client.fetch('KOSPI','20261217')),3);self.assertEqual(len(calls),2)
        # ETF 응답에는 시장 구분 필터를 보내지 않는다
        etf_calls=[]
        def fake_etf(url, params=None, timeout=None, allow_redirects=None):
            etf_calls.append((url,dict(params)));return self._response(self._body([self.dg_etf_row()]))
        with tempfile.TemporaryDirectory() as d,patch.object(self.p.requests.Session,'get',side_effect=fake_etf),patch.object(self.p.time,'sleep',lambda *a:None):
            got=p.DataGoKrClient('test-key',d).fetch('ETF','20261217')
            self.assertEqual(got[0]['srtnCd'],'0000D0')
            url,params=etf_calls[0]
            self.assertEqual(url,'https://apis.data.go.kr/1160100/GetSecuritiesProductInfoService_V3/getETFPriceInfo_V3')
            self.assertNotIn('mrktCls',params)
    def test_datagokr_client_empty_day_error_and_budget(self):
        p=self.p
        with tempfile.TemporaryDirectory() as d,patch.object(self.p.requests.Session,'get',return_value=self._response(self._body([],total=0))),patch.object(self.p.time,'sleep',lambda *a:None):
            client=p.DataGoKrClient('test-key',d)
            self.assertEqual(client.fetch('KOSPI','20261218'),[])
            self.assertFalse((Path(d)/'cache_datagokr'/'KOSPI'/'20261218.json').exists())
        with tempfile.TemporaryDirectory() as d,patch.object(self.p.requests.Session,'get',return_value=self._response(self._body([],code='30',msg='SERVICE_KEY_IS_NOT_REGISTERED_ERROR'))),patch.object(self.p.time,'sleep',lambda *a:None):
            with self.assertRaisesRegex(p.OfficialAPIError,'30.*SERVICE_KEY_IS_NOT_REGISTERED_ERROR'):
                p.DataGoKrClient('bad-key',d).fetch('KOSPI','20261217')
        with tempfile.TemporaryDirectory() as d,patch.object(self.p.requests.Session,'get',return_value=self._response(self._body([],total=0))),patch.object(self.p.time,'sleep',lambda *a:None):
            client=p.DataGoKrClient('test-key',d,budget=1)
            client.fetch('KOSPI','20261217')
            with self.assertRaisesRegex(p.OfficialAPIError,'일일 요청 예산'):
                client.fetch('KOSPI','20261216')
        with self.assertRaisesRegex(p.OfficialAPIError,'DATA_GO_KR_SERVICE_KEY'):
            p.DataGoKrClient('',d)
    def test_provider_switch_default_and_invalid(self):
        p=self.p
        os.environ.pop('OFFICIAL_PRICE_PROVIDER',None)
        self.assertEqual(p.official_provider(),'KRX_OPENAPI')
        os.environ['OFFICIAL_PRICE_PROVIDER']='data_go_kr'
        self.assertEqual(p.official_provider(),'DATA_GO_KR')
        os.environ['OFFICIAL_PRICE_PROVIDER']='NOPE'
        with self.assertRaisesRegex(p.OfficialAPIError,'OFFICIAL_PRICE_PROVIDER'):
            p.official_provider()
    def test_official_day_uses_datagokr_when_switched(self):
        p=self.p
        rows=[self.dg_stock_row(),self.dg_stock_row(srtnCd='000660',itmsNm='SK하이닉스',clpr='1224000',mrktTotAmt='865122089832000')]
        calls=[]
        def fake_get(url, params=None, timeout=None, allow_redirects=None):
            calls.append(dict(params));return self._response(self._body(rows))
        with tempfile.TemporaryDirectory() as d:
            os.environ.update({'OFFICIAL_PRICE_PROVIDER':'DATA_GO_KR','DATA_GO_KR_SERVICE_KEY':'test-key','CLOUDTREND_STATE_ROOT':d})
            with patch.object(p.requests.Session,'get',side_effect=fake_get),patch.object(p.time,'sleep',lambda *a:None):
                frame=p.official_day('KOSPI','20261217')
                self.assertEqual(sorted(frame.symbol),['000660','005930'])
                self.assertEqual(float(frame.loc[frame.symbol=='005930','close'].iloc[0]),179000)
                self.assertEqual(len(calls),1)
                self.assertEqual(p._OFFICIAL_QA[-1],{'date':'2026-12-17','market':'KOSPI','rawRows':2,'usableRows':2,'status':'received'})
                # 같은 날짜 두 번째 호출은 sqlite 캐시(_OFFICIAL_LOADED)로 끝난다
                self.assertEqual(len(p.official_day('KOSPI','20261217')),2);self.assertEqual(len(calls),1)
            # 기존 KRX 경로 기본값에서는 키 이름이 다르다
            self._reset();os.environ['OFFICIAL_PRICE_PROVIDER']='KRX_OPENAPI';os.environ.pop('KRX_OPENAPI_KEY',None)
            with self.assertRaisesRegex(p.KRXServiceUnavailable,'KRX_OPENAPI_KEY'):
                p.official_day('KOSPI','20261217')
    def test_official_day_datagokr_failure_is_sticky(self):
        p=self.p
        with tempfile.TemporaryDirectory() as d:
            os.environ.update({'OFFICIAL_PRICE_PROVIDER':'DATA_GO_KR','DATA_GO_KR_SERVICE_KEY':'bad','CLOUDTREND_STATE_ROOT':d})
            with patch.object(p.requests.Session,'get',return_value=self._response(self._body([],code='30',msg='SERVICE_KEY_IS_NOT_REGISTERED_ERROR'))),patch.object(p.time,'sleep',lambda *a:None):
                with self.assertRaisesRegex(p.KRXServiceUnavailable,'30'):
                    p.official_day('KOSPI','20261217')
                self.assertIn('SERVICE_KEY_IS_NOT_REGISTERED_ERROR',p._OFFICIAL_FAILURE)
                with patch.object(p.requests.Session,'get',side_effect=AssertionError('must not retry')):
                    with self.assertRaises(p.KRXServiceUnavailable):
                        p.official_day('KOSPI','20261216')
    def test_publication_evidence_reports_active_provider(self):
        import pandas as pd
        import collector as c
        p=self.p
        os.environ['OFFICIAL_PRICE_PROVIDER']='DATA_GO_KR'
        p._OFFICIAL_QA.append({'date':'2026-12-17','market':'KOSPI','rawRows':1,'usableRows':1,'status':'received'})
        p._OFFICIAL_QA.append({'date':'2026-12-17','market':'KOSDAQ','rawRows':1,'usableRows':1,'status':'received'})
        p._OFFICIAL_QA.append({'date':'2026-12-17','market':'ETF','rawRows':1,'usableRows':1,'status':'received'})
        fake=type('P',(),{'official_day':staticmethod(lambda market,day:pd.DataFrame([{'close':10}])),'official_provider':staticmethod(p.official_provider),'_OFFICIAL_QA':p._OFFICIAL_QA})
        pub=c.publication_evidence(fake,['2026-12-16','2026-12-17'],'2026-12-18T00:00:00Z')
        self.assertEqual(pub['markets']['KOSPI']['provider'],'DATA_GO_KR')
        self.assertEqual(pub['phase'],'FINAL')
