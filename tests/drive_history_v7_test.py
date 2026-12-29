import hashlib, importlib.util, io, json, os, re, sys, tempfile, unittest, urllib.error, zipfile
from pathlib import Path
from unittest.mock import patch
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'collectors'/'drive_history_v7'))
import history as h
from collector import incremental_plan,review_adjusted_corrections,run_lock,collect,MIN_ADJUSTED_REFRESH,vkospi_checkpoint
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
        # A symbol listed for fewer sessions than the window is admitted only over its
        # complete listed history (every session from the first observed one), recorded apart.
        young_plans=incremental_plan({'000002':set(sessions[20:])},['000002'],sessions,overlap=1,
                                     refresh_symbols=['000002'],refresh_overlap=MIN_ADJUSTED_REFRESH)
        young=review_adjusted_corrections([pair],young_plans,collected_dates={'000002':sessions[20:]})
        self.assertTrue(young['accepted'])
        self.assertEqual(young['windowSessions'],0);self.assertEqual(young['coverageSessions'],0)
        self.assertEqual(young['shortHistorySymbols'],[{'symbol':'000002','windowSessions':110,
                                                       'coverageSessions':110,'availableSessions':110}])
        young_truncated=review_adjusted_corrections([pair],young_plans,collected_dates={'000002':sessions[21:]})
        self.assertFalse(young_truncated['accepted'])
        self.assertEqual(young_truncated['rejected'][0]['reason'],'REFRESH_COVERAGE_INCOMPLETE')
        shifted=[dict(plan,start=sessions[21]) for plan in young_plans]
        not_whole=review_adjusted_corrections([pair],shifted,collected_dates={'000002':sessions[20:]})
        self.assertFalse(not_whole['accepted'])
        self.assertEqual(not_whole['rejected'][0]['reason'],'REFRESH_WINDOW_TOO_SHORT')
        young_short=review_adjusted_corrections([pair],incremental_plan(
            {'000002':set(sessions[20:])},['000002'],sessions,overlap=1,
            refresh_symbols=['000002'],refresh_overlap=60),
            collected_dates={'000002':sessions[20:]})
        self.assertFalse(young_short['accepted'])
        self.assertEqual(young_short['rejected'][0]['reason'],'REFRESH_WINDOW_TOO_SHORT')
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
    def test_excluded_symbols_are_sorted_unique_cover_registry_and_reach_notebook(self):
        excluded=json.loads((ROOT/'collectors'/'drive_history_v7'/'kr_excluded_symbols.json').read_text())
        self.assertTrue(all(isinstance(s,str) and re.fullmatch(r'[0-9A-Z]{6}',s) for s in excluded))
        self.assertEqual(excluded,sorted(set(excluded)))
        lifecycle=set(re.findall(r'symbol: "([0-9A-Z]{6})"',(ROOT/'src'/'lib'/'krEtfLifecycle.ts').read_text()))
        self.assertTrue(lifecycle<=set(excluded))
        notebook=json.loads((ROOT/'collectors'/'drive_history_v7'/'CloudTrend_Drive_History_Collector_v7.ipynb').read_text())
        code='\n'.join(''.join(c['source']) for c in notebook['cells'] if c['cell_type']=='code')
        self.assertIn(f'EXCLUDED_SYMBOLS = {excluded!r}',code)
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

def vkospi_row(day,close='47.39',name='코스피 200 변동성지수'):
    return {'basDt':day,'idxNm':name,'idxCsf':'파생상품지수','mkp':'46.10','hipr':'48.02','lopr':'45.87','clpr':close}

class VkospiProvider(unittest.TestCase):
    def test_normalize_keeps_only_exact_index_name_and_labels_source(self):
        import provider as p
        rows=[vkospi_row('20261217'),vkospi_row('20261217','10',name='코스피 200'),
              vkospi_row('20261216','44.20'),vkospi_row('20261215','9',name='코스피200 변동성지수')]
        frame=p.datagokr_vkospi_normalize(rows,'2026-12-15','2026-12-17')
        self.assertEqual(list(frame.date),['2026-12-16','2026-12-17'])
        latest=frame.iloc[-1]
        self.assertEqual((latest.symbol,latest.market,latest.securityType),('VKOSPI','INDEX','INDEX'))
        self.assertEqual(latest['name'],'코스피 200 변동성지수')
        self.assertEqual((latest.open,latest.high,latest.low,latest.close),(46.10,48.02,45.87,47.39))
        self.assertEqual(latest.priceSource,'DATA_GO_KR_DERIVATION_INDEX')
        empty=p.datagokr_vkospi_normalize([vkospi_row('20261217','10',name='다른지수')],'20261217','20261217')
        self.assertTrue(empty.empty);self.assertEqual(list(empty.columns),p.VKOSPI_COLUMNS)
    def test_normalize_rejects_range_duplicate_nonpositive_and_pre2020(self):
        import provider as p
        with self.assertRaisesRegex(p.OfficialAPIError,'범위 밖'):
            p.datagokr_vkospi_normalize([vkospi_row('20261218')],'20261215','20261217')
        with self.assertRaisesRegex(p.OfficialAPIError,'중복'):
            p.datagokr_vkospi_normalize([vkospi_row('20261217'),vkospi_row('20261217')],'20261215','20261217')
        for close in ('0','-1',''):
            with self.assertRaises(p.OfficialAPIError):
                p.datagokr_vkospi_normalize([vkospi_row('20261217',close)],'20261215','20261217')
        with self.assertRaisesRegex(p.OfficialAPIError,'2020년 이전'):
            p.datagokr_vkospi_normalize([vkospi_row('20191231')],'20191201','20200110')
        with self.assertRaisesRegex(p.OfficialAPIError,'형식 오류'):
            p.datagokr_vkospi_normalize([vkospi_row('20261301')],'20261201','20261231')
        broken=vkospi_row('20261217');del broken['mkp']
        with self.assertRaisesRegex(p.OfficialAPIError,'필수 응답 열'):
            p.datagokr_vkospi_normalize([broken],'20261215','20261217')
    def fake_session(self,pages,calls):
        class Response:
            status_code=200
            def __init__(self,total,items):self.total=total;self.items=items
            def json(self):
                return {'response':{'header':{'resultCode':'00','resultMsg':'NORMAL SERVICE.'},
                        'body':{'totalCount':self.total,'items':{'item':self.items}}}}
        class Session:
            def get(self,url,params=None,timeout=None,allow_redirects=None):
                calls.append((url,dict(params)))
                return Response(*pages[params['pageNo']-1])
        return Session()
    def test_client_paginates_period_query_and_counts_usage(self):
        import provider as p
        with tempfile.TemporaryDirectory() as tmp:
            client=p.DataGoKrClient('test-key',tmp)
            pages=[(2,[vkospi_row('20261216','44.20')]),(2,[vkospi_row('20261217')])]
            calls=[];client.session=self.fake_session(pages,calls)
            with patch.object(p.time,'sleep',lambda *_:None):
                rows=client.fetch_vkospi('2026-12-16','2026-12-17')
            self.assertEqual(len(rows),2);self.assertEqual(len(calls),2)
            url,params=calls[0]
            self.assertTrue(url.endswith('GetMarketIndexInfoService_V3/getDerivationProductMarketIndex_V3'))
            # endBasDt는 종료일 미포함이라 cutoff 다음 날을 보낸다.
            self.assertEqual((params['beginBasDt'],params['endBasDt']),('20261216','20261218'))
            self.assertEqual(params['idxNm'],'코스피 200 변동성지수')
            usage=list((Path(tmp)/'usage_datagokr').glob('*.json'))
            self.assertEqual(json.loads(usage[0].read_text())['attempts'],2)
    def test_client_caches_only_range_published_through_end(self):
        import provider as p
        with tempfile.TemporaryDirectory() as tmp:
            client=p.DataGoKrClient('test-key',tmp)
            calls=[];client.session=self.fake_session([(1,[vkospi_row('20261217')])],calls)
            with patch.object(p.time,'sleep',lambda *_:None):
                client.fetch_vkospi('20261216','20261217')
            cache=Path(tmp)/'cache_datagokr'/'VKOSPI'/'20261216_20261217.json'
            self.assertTrue(cache.exists())
            resumed=p.DataGoKrClient('test-key',tmp)
            resumed.session=self.fake_session([],[])  # 호출되면 IndexError
            self.assertEqual(len(resumed.fetch_vkospi('20261216','20261217')),1)
            # 종료일 행이 아직 없는 구간은 캐시하지 않아 오후 확정 수집을 막지 않는다.
            pending=p.DataGoKrClient('test-key',tmp)
            pending.session=self.fake_session([(1,[vkospi_row('20261216','44.20')])],[])
            with patch.object(p.time,'sleep',lambda *_:None):
                pending.fetch_vkospi('20261216','20261218')
            self.assertFalse((Path(tmp)/'cache_datagokr'/'VKOSPI'/'20261216_20261218.json').exists())
    def test_client_rejects_count_mismatch(self):
        import provider as p
        with tempfile.TemporaryDirectory() as tmp:
            client=p.DataGoKrClient('test-key',tmp)
            client.session=self.fake_session([(3,[vkospi_row('20261217')]),(3,[])],[])
            with patch.object(p.time,'sleep',lambda *_:None):
                with self.assertRaisesRegex(p.OfficialAPIError,'건수 불일치'):
                    client.fetch_vkospi('20261216','20261217')

class VkospiCheckpoint(unittest.TestCase):
    sessions=['2026-12-15','2026-12-16','2026-12-17','2026-12-18']
    def frame(self,days):
        import provider as p
        return p.datagokr_vkospi_normalize(
            [vkospi_row(d.replace('-','')) for d in days],self.sessions[0],self.sessions[-1])
    def test_exact_and_pending_publication_write_checkpoint(self):
        with tempfile.TemporaryDirectory() as tmp:
            file,evidence=vkospi_checkpoint(tmp,self.sessions[0],self.sessions[-1],self.sessions,
                                            lambda first,cutoff:self.frame(self.sessions))
            self.assertEqual(evidence['status'],'EXACT_READY')
            self.assertEqual((evidence['rows'],evidence['latestDate'],evidence['failureReason']),
                             (4,'2026-12-18',None))
            text=file.read_text(encoding='utf-8-sig')
            self.assertIn('VKOSPI',text);self.assertIn('DATA_GO_KR_DERIVATION_INDEX',text)
            file,evidence=vkospi_checkpoint(tmp,self.sessions[0],self.sessions[-1],self.sessions,
                                            lambda first,cutoff:self.frame(self.sessions[:-1]))
            self.assertEqual(evidence['status'],'PENDING_PUBLICATION')
            self.assertEqual(evidence['latestDate'],'2026-12-17');self.assertTrue(file.exists())
    def test_failure_leaves_no_file_and_redacts_secret(self):
        import provider as p
        with tempfile.TemporaryDirectory() as tmp:
            stale=Path(tmp)/'checkpoints'/'VKOSPI.csv';stale.parent.mkdir(parents=True);stale.write_text('old')
            def fetch(first,cutoff):raise p.OfficialAPIError('인증 실패 test-secret-value')
            file,evidence=vkospi_checkpoint(tmp,self.sessions[0],self.sessions[-1],self.sessions,
                                            fetch,redact=('test-secret-value',))
            self.assertIsNone(file);self.assertFalse(stale.exists())
            self.assertEqual(evidence['status'],'UNAVAILABLE');self.assertEqual(evidence['rows'],0)
            self.assertNotIn('test-secret-value',evidence['failureReason'])
            self.assertIn('<redacted>',evidence['failureReason'])
    def test_stale_gap_and_empty_series_fall_back_without_file(self):
        cases=[(self.sessions[:2],'VKOSPI_LATEST_BEFORE_PREVIOUS_SESSION'),
               ([self.sessions[0],self.sessions[2],self.sessions[3]],'VKOSPI_MISSING_SESSIONS:1:2026-12-16'),
               ([],'VKOSPI_NO_ROWS_IN_RANGE')]
        for days,reason in cases:
            with tempfile.TemporaryDirectory() as tmp:
                file,evidence=vkospi_checkpoint(tmp,self.sessions[0],self.sessions[-1],self.sessions,
                                                lambda first,cutoff,days=days:self.frame(days))
                self.assertIsNone(file);self.assertEqual(evidence['status'],'UNAVAILABLE')
                self.assertEqual(evidence['failureReason'],reason)
                self.assertFalse((Path(tmp)/'checkpoints'/'VKOSPI.csv').exists())

if __name__=='__main__':unittest.main()

class ColumnDiet(unittest.TestCase):
    KEPT_COLUMNS = {
        'symbol','name','market','securityType','date','open','high','low','close','volume',
        'tradingValue','tradingValueSource','marketCap','listedShares','marketCapSource','priceSource',
        'krxMarketCap','krxListedShares','krxTradingValue','krxVolume',
        'foreignNetBuyValue','institutionNetBuyValue',
        'shortSellingVolumeRate','lendingBalanceQuantity',
        'etfTradingValue','etfNav','etfMarketCap','etfNetAssetTotalAmount','etfListedUnits',
        'etfUnderlyingIndexClose','etfUnderlyingIndexName',
        'foreignNetBuyVolume','institutionNetBuyVolume',
    }
    def test_excluded_columns_keep_engine_fields_and_match_source_schema(self):
        import provider as p
        excluded=p.CSV_EXCLUDED_COLUMNS
        self.assertEqual(len(excluded),39);self.assertEqual(len(excluded),len(set(excluded)))
        self.assertFalse(set(excluded)&self.KEPT_COLUMNS)
        # sourceData.ts의 OPTIONAL_SOURCE_COLUMNS(하위호환 수용 목록)와 정확히 같은 목록이어야 한다.
        text=(ROOT/'src'/'lib'/'sourceData.ts').read_text(encoding='utf-8')
        block=re.search(r'export const OPTIONAL_SOURCE_COLUMNS = \[(.*?)\] as const satisfies',text,re.S)
        self.assertIsNotNone(block)
        self.assertEqual(sorted(re.findall(r'"([A-Za-z0-9_]+)"',block.group(1))),sorted(excluded))
    def legacy_prune(self,frame):
        import provider as p
        pruned=p.prune_output_columns(frame)
        self.assertEqual(list(pruned.columns),[c for c in frame.columns if c not in set(p.CSV_EXCLUDED_COLUMNS)])
        self.assertFalse(set(pruned.columns)&set(p.CSV_EXCLUDED_COLUMNS))
        for c in pruned.columns:
            self.assertEqual(list(pruned[c]),list(frame[c]))
        return pruned
    def investor_record(self,day):
        return {'date':day,'individual':{'buyVolume':100,'sellVolume':90,'netBuyVolume':10},
                'foreigner':{'buyVolume':50,'sellVolume':40,'netBuyVolume':10},
                'institution':{'buyVolume':30,'sellVolume':20,'netBuyVolume':10,'breakdown':{
                    'financialInvestment':{'netBuyVolume':1},'insurance':{'netBuyVolume':2},
                    'trust':{'netBuyVolume':3},'privateEquityFund':{'netBuyVolume':4},
                    'bank':{'netBuyVolume':5},'otherFinancialInstitution':{'netBuyVolume':6},
                    'pensionFund':{'netBuyVolume':7}}},
                'otherCorporation':{'buyVolume':5,'sellVolume':5,'netBuyVolume':0},
                'foreignerHolding':{'holdingQuantity':1000,'limitQuantity':2000,'holdingRate':0.5},
                'cfd':{'buyBalanceQuantity':1,'buyBalanceRate':0.1,'sellBalanceQuantity':2,'sellBalanceRate':0.2},
                'updatedAt':day+'T18:00:00+09:00'}
    def frame_setup(self):
        import pandas as pd
        import provider as p
        days=[(pd.Timestamp.now(tz='Asia/Seoul').normalize()-pd.Timedelta(days=n)).strftime('%Y-%m-%d') for n in (2,1)]
        candles=pd.DataFrame([{'date':d,'open':100.0,'high':110.0,'low':90.0,'close':100.0,'volume':1000.0} for d in days])
        def trend(symbol,suffix,parser,target_count=1):
            if suffix=='investor-trading':
                rows=[{**parser(self.investor_record(d)),'date':d} for d in days]
            elif suffix=='short-selling':
                rows=[{'shortSellingVolume':10.0,'shortSellingAmount':1000.0,'shortSellingVolumeRate':1.5,
                       'shortSellingAmountRate':1.4,'shortUpdatedAt':d+'T18:00:00+09:00','date':d} for d in days]
            elif suffix=='securities-lending':
                rows=[{'lendingExecutionQuantity':1.0,'lendingRepaymentQuantity':1.0,
                       'lendingBalanceQuantity':500.0,'lendingBalanceAmount':50000.0,
                       'lendingUpdatedAt':d+'T18:00:00+09:00','date':d} for d in days]
            else:
                raise AssertionError(suffix)
            return pd.DataFrame(rows)
        etf_ref=pd.DataFrame([{'date':d,'etfTradingValue':100000.0,'etfNav':100.0,'etfMarketCap':1000000.0,
                               'etfNetAssetTotalAmount':900000.0,'etfListedUnits':10000.0,
                               'etfUnderlyingIndexClose':2000.0,'etfUnderlyingIndexName':'테스트지수'} for d in days])
        return days,candles,trend,etf_ref
    def test_build_symbol_frame_outputs_pruned_stock_and_etf_columns(self):
        import pandas as pd
        import provider as p
        days,candles,trend,etf_ref=self.frame_setup()
        for symbol,is_etf in [('000100',False),('0000D0',True)]:
            p.TARGET_COUNT=p.FLOW_COUNT=2;p.COLLECTION_CUTOFF_DATE=None;p._stage_frames.clear()
            info={'name':'테스트','market':'KOSPI' if not is_etf else 'ETF','type':'ETF' if is_etf else 'STOCK'}
            with patch.object(p,'symbol_info',{symbol:info},create=True),patch.object(p,'ETF_SET',{symbol} if is_etf else set(),create=True),\
                 patch.object(p,'get_candles_frame',lambda *a,**k:candles.copy()),\
                 patch.object(p,'fetch_trend_frame',trend),\
                 patch.object(p,'get_krx_etf_reference_frame',lambda *a:etf_ref.copy()),\
                 patch.object(p,'get_krx_etf_investor_value_frame',lambda *a:pd.DataFrame(columns=['date'])),\
                 patch.object(p,'COLLECT_TOSS_INVESTOR',True),patch.object(p,'COLLECT_TOSS_SHORT',True),\
                 patch.object(p,'COLLECT_TOSS_LENDING',True),patch.object(p,'COLLECT_KRX_ETF',True):
                frame=p.build_symbol_frame(symbol)
                self.assertEqual(len(frame),2)
                self.assertFalse(set(frame.columns)&set(p.CSV_EXCLUDED_COLUMNS))
                etf_cols={'etfTradingValue','etfNav','etfMarketCap','etfNetAssetTotalAmount','etfListedUnits',
                          'etfUnderlyingIndexClose','etfUnderlyingIndexName'}
                krx_cols={'krxMarketCap','krxListedShares','krxTradingValue','krxVolume'}
                if is_etf:
                    # ETF는 build_symbol_frame만으로는 KRX 시가총액 컬럼(krxMarketCap/krxListedShares/
                    # krxTradingValue)과 short/lending이 없다. 아침 enrichment가 KRX 3컬럼을 더한다.
                    expected=self.KEPT_COLUMNS-krx_cols-{'shortSellingVolumeRate','lendingBalanceQuantity'}
                    self.assertEqual(set(frame.columns),expected)
                    self.assertEqual(len(frame.columns),27)
                else:
                    expected=self.KEPT_COLUMNS-etf_cols-krx_cols
                    self.assertEqual(set(frame.columns),expected)
                    self.assertEqual(len(frame.columns),22)
                    # collector는 official_symbol_frame의 KRX 컬럼을 합쳐 최종 26컬럼 CSV를 만든다.
                    exact=pd.DataFrame([{'date':d,'krxTradingValue':100000.0,'krxMarketCap':1000000.0,
                                         'krxListedShares':10000.0,'krxVolume':1000.0} for d in days])
                    frame=frame.drop(columns=[c for c in exact.columns if c!='date' and c in frame],errors='ignore').merge(exact,on='date',how='left',validate='one_to_one')
                    self.assertEqual(set(frame.columns),self.KEPT_COLUMNS-etf_cols)
                    self.assertEqual(len(frame.columns),26)
                quality=p._completion_quality(frame,symbol)
                self.assertTrue(quality['ok'],quality['reason'])
                self.assertEqual(quality['metrics'].get('tossShort',1.0),1.0)
        p._stage_frames.clear()
    def test_prune_keeps_kept_values_and_legacy_columns_parse(self):
        import pandas as pd
        import provider as p
        legacy=pd.DataFrame([{'symbol':'000100','date':'2026-12-23','close':100.0,'tradingValue':100000.0,
                              'shortSellingVolume':10.0,'shortSellingVolumeRate':1.5,'lendingBalanceQuantity':500.0,
                              'programTradeSource':None,'investorValueSource':'TOSS_NET_VOLUME_X_CLOSE_PROXY',
                              'individualNetBuyValue':500.0}])
        pruned=self.legacy_prune(legacy)
        self.assertEqual(list(pruned.columns),['symbol','date','close','tradingValue','shortSellingVolumeRate','lendingBalanceQuantity'])
        # 기존 61컬럼 CSV(제외 컬럼 포함)도 collector.read_frame/load_observations가 그대로 읽는다.
        with tempfile.TemporaryDirectory() as tmp:
            f=Path(tmp)/'0000D0.csv'
            f.write_text('symbol,name,market,securityType,date,open,high,low,close,volume,programTradeSource,shortSellingVolumeRate,lendingBalanceQuantity\n'
                         '0000D0,테스트,ETF,ETF,2026-12-23,1,1,1,1,1,,2.5,300\n',encoding='utf-8-sig')
            loaded=__import__('collector').read_frame(f)
            self.assertEqual(list(loaded.columns),['symbol','name','market','securityType','date','open','high','low','close','volume','programTradeSource','shortSellingVolumeRate','lendingBalanceQuantity'])
            self.assertEqual(loaded.iloc[0]['shortSellingVolumeRate'],2.5)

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
        vkospi_mode={'value':'unavailable'}
        def vkospi(first,cutoff):
            if vkospi_mode['value']!='ok':
                raise p.OfficialAPIError('공공데이터포털 DATA_GO_KR_SERVICE_KEY가 필요합니다.')
            return p.datagokr_vkospi_normalize(
                [vkospi_row(d.replace('-','')) for d in sessions if first<=d<=cutoff],first,cutoff)
        with tempfile.TemporaryDirectory() as temp,ExitStack() as stack:
            root=Path(temp); baseline=root/'baseline';baseline.mkdir()
            old=price('000001',sessions[:1]);old=pd.concat([old,price('000002',sessions[:1])]);old.to_csv(baseline/'old.csv',index=False)
            previous={'requestedSymbols':['000001','000002']}
            manifest={'sources':[{'member':'old.csv','sha256':'0'*64,'sourceRecord':{'validation_result':{'krPublication':{'manifestText':json.dumps(previous)}}}}]}
            for key,value in {'TossClient':lambda:object(),'validate_toss_openapi':lambda strict:None,'get_candles_frame':candles,'build_symbol_frame':build,
                'official_day':official,'official_symbol_frame':lambda *a:pd.DataFrame(), '_completion_quality':lambda *a:{'ok':True},
                'get_market_investor_flow_frame':lambda *a:pd.DataFrame(),
                'fetch_vkospi_frame':vkospi}.items():stack.enter_context(patch.object(p,key,value))
            stack.enter_context(patch.dict(os.environ,{'TOSS_CLIENT_ID':'test','TOSS_CLIENT_SECRET':'test'}))
            with self.assertRaises(KeyboardInterrupt):collect(baseline,manifest,root,cutoff=sessions[-1],run_id='resume001')
            self.assertTrue((root/'runs'/'resume001'/'checkpoints'/'000001.csv').exists())
            mode['value']='ok';p._OFFICIAL_QA=[]
            done=collect(baseline,manifest,root,cutoff=sessions[-1],run_id='resume001');self.assertTrue(done['complete'])
            self.assertEqual(calls.count('000001'),1)
            # VKOSPI 수집 실패는 증거만 남기고 run을 incomplete로 만들지 않는다.
            self.assertEqual(done['vkospiEvidence']['status'],'UNAVAILABLE')
            self.assertNotIn('VKOSPI.csv',[entry['name'] for entry in done['deltaMembers']])
            self.assertEqual(done['missingIndexSymbols'],[])
            before=len(calls);self.assertEqual(collect(baseline,manifest,root,cutoff=sessions[-1],run_id='resume001'),done);self.assertEqual(len(calls),before)
            mode['value']='date-gap';p._OFFICIAL_QA=[]
            broken=collect(baseline,manifest,root,cutoff=sessions[-1],run_id='dategap01');self.assertFalse(broken['complete']);self.assertEqual(broken['missingSymbolCount'],2)
            mode['value']='price-missing';p._OFFICIAL_QA=[]
            excluded=collect(baseline,manifest,root,cutoff=sessions[-1],run_id='missing01');self.assertTrue(excluded['complete']);self.assertEqual(excluded['requestedSymbols'],['000001']);self.assertEqual(excluded['missingPriceExcludedSymbols'][0]['symbol'],'000002')
            mode['value']='pending';p._OFFICIAL_QA=[]
            pending=collect(baseline,manifest,root,cutoff=sessions[-1],run_id='pending01');self.assertEqual(pending['krxPublicationEvidence']['phase'],'PRELIMINARY')
            mode['value']='ok';vkospi_mode['value']='ok';p._OFFICIAL_QA=[]
            with_vkospi=collect(baseline,manifest,root,cutoff=sessions[-1],run_id='vkospi01')
            self.assertTrue(with_vkospi['complete'])
            self.assertEqual(with_vkospi['vkospiEvidence']['status'],'EXACT_READY')
            self.assertEqual(with_vkospi['vkospiEvidence']['latestDate'],sessions[-1])
            self.assertIn('VKOSPI.csv',[entry['name'] for entry in with_vkospi['deltaMembers']])
            vkospi_mode['value']='unavailable'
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
