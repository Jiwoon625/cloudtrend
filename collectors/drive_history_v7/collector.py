"""Separate mounted-Drive collector. Immutable baseline + ordered delta layers; merging is TS engine only."""
from __future__ import annotations
import csv, io, json, os, re, time, uuid, zipfile
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from history import BASELINE_SHA, atomic, checked, require, sha
VERSION='drive-history-collector-v7.0-preview'
# The engine's longest look-back (MA120/120-session eligibility). A restated basis is only
# continuous for every indicator when the refreshed window covers at least this many sessions.
MIN_ADJUSTED_REFRESH=120

def load_observations(baseline, manifest, delta_paths=()):
    # This is coverage planning, NOT a pandas replacement for the field-level official parser.
    dates={}; metadata={}; last_price={}; latest_values={}
    files=[Path(baseline)/s['member'] for s in manifest['sources']]+list(delta_paths)
    for file in files:
        with file.open(encoding='utf-8-sig',newline='') as f:
            for r in csv.DictReader(f):
                symbol=r['symbol']; day=r['date']; kind=r.get('type',r.get('securityType',''))
                dates.setdefault(symbol,set()).add(day)
                if symbol not in metadata or day>=metadata[symbol]['date']:
                    metadata[symbol]={'name':r.get('name',symbol),'market':r.get('market',''),'type':kind,'date':day}
                try: positive=float(r.get('close') or 0)>0
                except ValueError: positive=False
                if positive: last_price[symbol]=max(day,last_price.get(symbol,''))
                # Retain only observed price fields for correction detection. Never fill analytical data here.
                key=(symbol,day)
                values=latest_values.setdefault(key,{})
                for field in ('open','high','low','close','volume'):
                    if r.get(field,'').strip(): values[field]=r[field]
    return dates,metadata,last_price,latest_values

def incremental_plan(dates, universe, sessions, overlap=5, pending_dates=(), refresh_symbols=(), refresh_overlap=None):
    require(sessions and sessions==sorted(set(sessions)),'Invalid provider calendar')
    require(isinstance(overlap,int) and overlap>=1,'Overlap must be positive')
    plans=[]
    refresh=list(refresh_symbols)
    require(len(set(refresh))==len(refresh),'Duplicate adjusted-refresh symbol')
    require(set(refresh)<=set(universe),'Adjusted refresh is limited to the configured universe')
    if refresh:
        require(isinstance(refresh_overlap,int) and refresh_overlap>overlap,
                'Adjusted refresh window must exceed the incremental overlap')
    for symbol in universe:
        known=dates.get(symbol,set()); require(known,'New symbol requires an explicitly reviewed history bootstrap')
        first=min(known); expected=[d for d in sessions if d>=first]
        gaps=[d for d in expected if d not in known]
        window=refresh_overlap if symbol in refresh else overlap
        recheck=expected[-window:]+[d for d in pending_dates if d>=first and d<=sessions[-1]]
        wanted=sorted(set(gaps+recheck)); start=wanted[0] if wanted else sessions[-1]
        plans.append({'symbol':symbol,'firstObserved':first,'lastObserved':max(known),'missingSessions':gaps,
                      'recheckSessions':sorted(set(recheck)),'start':start,'end':sessions[-1],
                      'adjustedRefresh':symbol in refresh,'windowSessions':window,
                      'providerSessions':sum(d>=start for d in sessions)})
    return plans

def refresh_window(plan):
    """The actual last-window sessions a refresh must re-collect, not the plan start.

    `plan['start']` can sit far before the window when an old gap is also being filled, so
    judging coverage from start/end alone would admit restatements outside the refreshed
    span. Pending recheck dates older than the window likewise do not widen it.
    """
    recheck=sorted(set(plan.get('recheckSessions') or []))
    window=plan.get('windowSessions') or 0
    return recheck[-window:] if window and len(recheck)>=window else recheck

def whole_listed_history_window(plan, window, minimum_window):
    """Whether the refreshed span is the complete listed history of a young symbol.

    A symbol listed for fewer sessions than the indicator window cannot re-collect 120
    sessions. Its whole listed history is then the longest window any indicator can see,
    so refreshing every session from the first observed one keeps the basis continuous.
    The plan must have requested the standard window, started at the first observed
    session, and counted exactly the sessions of the refresh window from that start.
    """
    return (plan.get('windowSessions',0)>=minimum_window
            and plan.get('start')==plan.get('firstObserved')
            and isinstance(plan.get('providerSessions'),int)
            and 0<len(window)==plan['providerSessions'])

def review_adjusted_corrections(corrections, plans, *, minimum_window=MIN_ADJUSTED_REFRESH,
                                collected_dates=None):
    """Decide whether detected restatements are fully covered by a requested adjusted refresh.

    A restatement may only leave quarantine when every changed pair belongs to a symbol whose
    provider candle series was re-collected over the whole indicator window. The plan alone
    is not proof: `collected_dates` must carry the dates actually present in the collected
    frame/checkpoint for each corrected symbol, so a truncated refresh (for example a
    temporary file lost to a full /tmp) cannot be reported as accepted=true. A symbol whose
    complete listed history is shorter than the window is admitted only over that whole
    listed history and is recorded separately in `shortHistorySymbols`. Anything else stays
    an unresolved correction and keeps the run incomplete.
    """
    by_symbol={p['symbol']:p for p in plans}
    symbols=sorted({c['symbol'] for c in corrections}); dates=sorted({c['date'] for c in corrections})
    rejected=[]; coverage=[]; short_history_symbols=[]
    for symbol in symbols:
        plan=by_symbol.get(symbol)
        if plan is None: rejected.append({'symbol':symbol,'reason':'SYMBOL_NOT_IN_COLLECTION_PLAN'});continue
        if not plan.get('adjustedRefresh'): rejected.append({'symbol':symbol,'reason':'NO_ADJUSTED_REFRESH_WINDOW'});continue
        window=refresh_window(plan)
        short_history=len(window)<minimum_window
        if plan['windowSessions']<minimum_window or (short_history and not whole_listed_history_window(plan,window,minimum_window)):
            rejected.append({'symbol':symbol,'reason':'REFRESH_WINDOW_TOO_SHORT'});continue
        days=sorted({c['date'] for c in corrections if c['symbol']==symbol})
        if not set(days)<=set(window):
            rejected.append({'symbol':symbol,'reason':'RESTATEMENT_OUTSIDE_REFRESH_WINDOW'});continue
        if not collected_dates or symbol not in collected_dates:
            rejected.append({'symbol':symbol,'reason':'REFRESH_COVERAGE_UNVERIFIED'});continue
        collected=set(collected_dates[symbol]); missing=[d for d in window if d not in collected]
        if not short_history: coverage.append(len(window)-len(missing))
        if missing:
            rejected.append({'symbol':symbol,'reason':'REFRESH_COVERAGE_INCOMPLETE',
                             'missingCount':len(missing),'missingSessions':missing[:10]});continue
        if short_history:
            short_history_symbols.append({'symbol':symbol,'windowSessions':len(window),
                                          'coverageSessions':len(window)-len(missing),
                                          'availableSessions':plan['providerSessions']})
    for c in corrections:
        if c.get('provider')!='TOSS_ADJUSTED_CANDLE':
            rejected.append({'symbol':c['symbol'],'date':c['date'],'field':c['field'],'reason':'UNPROVEN_PROVIDER'});break
    short_set={entry['symbol'] for entry in short_history_symbols}
    windows=[by_symbol[s]['windowSessions'] for s in symbols if s in by_symbol and by_symbol[s].get('adjustedRefresh') and s not in short_set]
    accepted=bool(symbols) and not rejected
    return {'version':'kr-adjusted-correction-review-v1','accepted':accepted,
            'detectedCount':len(corrections),'symbolCount':len(symbols),'symbols':symbols,
            'pairCount':len({(c['symbol'],c['date']) for c in corrections}),'dates':dates,
            'fields':sorted({c['field'] for c in corrections}),'provider':'TOSS_ADJUSTED_CANDLE',
            'minimumWindowSessions':minimum_window,'windowSessions':min(windows) if windows else 0,
            'coverageSessions':min(coverage) if coverage else 0,
            'shortHistorySymbols':short_history_symbols,
            'reason':'ADJUSTED_RESTATEMENT_COVERED_BY_REFRESH_WINDOW' if accepted else 'UNCOVERED_PRICE_RESTATEMENT',
            'rejected':rejected[:50]}

@contextmanager
def run_lock(directory):
    """Same mounted filesystem writer exclusion; never promotes a shared latest/baseline pointer."""
    directory=Path(directory); directory.mkdir(parents=True,exist_ok=True); lock=directory/'writer.lock'
    try: fd=os.open(lock,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
    except FileExistsError: raise RuntimeError('This run is locked; resume after the other writer stops. Stale locks require inspection.') from None
    try:
        os.write(fd,str(os.getpid()).encode());os.close(fd);yield
    finally: lock.unlink(missing_ok=True)

def frame_csv(frame): return frame.to_csv(index=False,na_rep='',lineterminator='\n').encode('utf-8-sig')
def read_frame(file):
    import pandas as pd
    return pd.read_csv(file,dtype={'symbol':str,'date':str},keep_default_na=False)

def publication_evidence(p, sessions, checked_at):
    latest=sessions[-1]; previous=sessions[-2]; markets={};pending=False
    for market in ('KOSPI','KOSDAQ','ETF'):
        frame=p.official_day(market,latest)
        qa=next(q for q in p._OFFICIAL_QA if q['date']==latest and q['market']==market)
        if len(frame): last=latest;status='EXACT_READY'
        else:
            require(len(p.official_day(market,previous))>0,'KRX publication gap is not a verified one-session delay')
            last=previous;status='PENDING_PUBLICATION';pending=True
        markets[market]={'provider':p.official_provider(),'targetDate':latest,'lastPublishedDate':last,'status':status,
                        'rawRows':qa['rawRows'],'usableRows':qa['usableRows'],'responseStatus':qa['status'],
                        'referenceOnlyPrices':qa['status']=='reference_only_no_prices'}
    return {'version':'krx-publication-readiness-v1','phase':'PRELIMINARY' if pending else 'FINAL',
            'calendar':{'latestSession':latest,'previousSession':previous,'sessions':sessions,'checkedAt':checked_at,
                        'source':'TOSS_BOTH_MARKET_INDEX_CANDLES'},'markets':markets}

def vkospi_checkpoint(run, first, cutoff, sessions, fetch, redact=()):
    """Collect the VKOSPI index checkpoint beside KOSPI/KOSDAQ without gating the run.

    The confirmed VKOSPI row is published after 13:00 on the next business day, so a
    latest row on the previous session is normal (PENDING_PUBLICATION), not a failure.
    Any collection/validation failure, a stale latest row, or a missing session inside
    the collected span leaves no VKOSPI file and only evidence: the engine then falls
    back to its realized-volatility proxy and labels the source itself. Partial or
    malformed data never becomes a delta row.
    """
    import pandas as pd
    evidence={'version':'vkospi-evidence-v1','status':'UNAVAILABLE',
              'source':'DATA_GO_KR_DERIVATION_INDEX','indexName':'코스피 200 변동성지수',
              'requestedStart':first,'requestedEnd':cutoff,'latestDate':None,'rows':0,
              'failureReason':None}
    file=Path(run)/'checkpoints'/'VKOSPI.csv'
    def unavailable(reason, rows=0, latest=None):
        evidence.update(status='UNAVAILABLE',rows=rows,latestDate=latest,failureReason=reason)
        file.unlink(missing_ok=True)
        return None,evidence
    try:
        frame=fetch(first,cutoff)
    except Exception as exc:
        reason=f'{type(exc).__name__}: {exc}'
        for secret in redact:
            if secret: reason=reason.replace(secret,'<redacted>')
        return unavailable(reason[:300])
    rows=0;latest=None
    try:
        require(frame is not None and len(frame)>0,'VKOSPI_NO_ROWS_IN_RANGE')
        rows=len(frame)
        require({'symbol','name','market','securityType','date','open','high','low','close','priceSource'}
                <=set(frame.columns),'VKOSPI_FRAME_SCHEMA_INVALID')
        dates=[str(d) for d in frame.date];latest=max(dates)
        require(all(re.fullmatch(r'\d{4}-\d{2}-\d{2}',d) for d in dates),'VKOSPI_DATE_INVALID')
        require(len(set(dates))==len(dates),'VKOSPI_DUPLICATE_DATE')
        require(all(first<=d<=cutoff for d in dates),'VKOSPI_DATE_OUT_OF_RANGE')
        require(all(str(s)=='VKOSPI' for s in frame.symbol)
                and all(str(m)=='INDEX' for m in frame.market)
                and all(str(t)=='INDEX' for t in frame.securityType)
                and all(str(s)=='DATA_GO_KR_DERIVATION_INDEX' for s in frame.priceSource),
                'VKOSPI_ROW_IDENTITY_INVALID')
        closes=pd.to_numeric(frame.close,errors='coerce')
        require(bool(closes.notna().all() and closes.gt(0).all()),'VKOSPI_CLOSE_NOT_POSITIVE')
        expected=[d for d in sessions if first<=d<=latest]
        missing=[d for d in expected if d not in set(dates)]
        require(not missing,f"VKOSPI_MISSING_SESSIONS:{len(missing)}:{','.join(missing[:5])}")
        require(set(dates)<=set(expected),'VKOSPI_NON_SESSION_DATE')
        previous=sessions[-2] if len(sessions)>=2 else cutoff
        require(latest>=previous,'VKOSPI_LATEST_BEFORE_PREVIOUS_SESSION')
    except Exception as exc:
        return unavailable(str(exc)[:300],rows=rows,latest=latest)
    frame=frame.sort_values('date').copy()
    atomic(file,frame_csv(frame))
    evidence.update(status='EXACT_READY' if latest==cutoff else 'PENDING_PUBLICATION',
                    latestDate=latest,rows=rows,failureReason=None)
    return file,evidence

def collect(baseline, manifest, root, *, cutoff, run_id=None, excluded_symbols=(), overlap=5, parent=None,
            refresh_symbols=(), refresh_overlap=MIN_ADJUSTED_REFRESH):
    """Uses the existing approved Toss/KRX endpoints in Colab; no Supabase credential is needed.

    `refresh_symbols` re-collects the provider's adjusted candle series over the full indicator
    window for the named symbols, so a corporate-action restatement is continuous instead of
    leaving old-basis rows next to new-basis rows.
    """
    import pandas as pd
    import provider as p
    run_id=run_id or uuid.uuid4().hex;require(re.fullmatch(r'[A-Za-z0-9_-]{8,128}',run_id),'Invalid run ID')
    require(re.fullmatch(r'\d{4}-\d{2}-\d{2}',cutoff),'Invalid price cutoff')
    require(not parent,'Parent delta promotion is disabled until distributed CAS is validated; baseline preview only')
    run=Path(root)/'runs'/run_id; run.mkdir(parents=True,exist_ok=True)
    with run_lock(run):
        code_hashes={n:sha((Path(__file__).parent/n).read_bytes()) for n in ['history.py','provider.py','collector.py','colab_support.py']}
        request_key=sha(json.dumps({'codeHashes':code_hashes,'cutoff':cutoff,'excluded':sorted(excluded_symbols),'overlap':overlap,'refreshSymbols':sorted(set(refresh_symbols)),'refreshOverlap':refresh_overlap if refresh_symbols else 0,'baseline':BASELINE_SHA,'version':VERSION},sort_keys=True).encode())
        request_path=run/'request-identity.txt'
        if request_path.exists():require(request_path.read_text()==request_key,'Run ID already has different collection parameters')
        else:atomic(request_path,request_key.encode())
        # A completed run is immutable. Reusing its ID returns exact verified artifacts, not a new collection.
        final=run/'complete-manifest.json'
        if final.exists():
            done=json.loads(final.read_text());require(done['baselineSha256']==BASELINE_SHA and done['cutoffDateInclusive']==cutoff and done.get('adjustedRefreshSymbols',[])==sorted(set(refresh_symbols)) and done.get('adjustedRefreshWindow',0)==(refresh_overlap if refresh_symbols else 0) and not done.get('adjustedRefreshFailures'),'Completed run has different parameters')
            for f in done['files']:checked((run/f['name']).read_bytes(),f)
            return done
        created_path=run/'created-at.txt'
        if not created_path.exists():atomic(created_path,datetime.now(timezone.utc).isoformat().encode())
        created=created_path.read_text(); p.CLIENT_ID=os.environ['TOSS_CLIENT_ID'];p.CLIENT_SECRET=os.environ['TOSS_CLIENT_SECRET']
        p.COLLECTION_CUTOFF_DATE=cutoff;p.COLLECTION_CUTOFF_BEFORE=cutoff+'T23:59:59+09:00'
        p.OUTPUT_ROOT=run;p.REFRESH_CACHE=True
        os.environ['CLOUDTREND_STATE_ROOT']=str(run)
        p.client=p.TossClient();p.validate_toss_openapi(strict=True)
        dates,metadata,last_price,old_prices=load_observations(baseline,manifest)
        require(cutoff>max(max(v) for v in dates.values()),'New preview runs must be later than the immutable baseline; same-session revisions require the publication adapter')
        # Recover the actual configured universe, never expand to old inactive/research instruments.
        previous=json.loads(manifest['sources'][-1]['sourceRecord']['validation_result']['krPublication']['manifestText'])
        exclusions=set(excluded_symbols)
        configured=previous['requestedSymbols'];universe=[s for s in configured if s not in exclusions]
        require(universe and all(s in metadata for s in universe),'Configured universe metadata is incomplete')
        p.ETF_SET={s for s in universe if metadata[s]['type']=='ETF'};p.symbol_info=metadata
        calendar_count=max(520,(pd.Timestamp(cutoff)-pd.Timestamp(min(min(v) for v in dates.values()))).days+20)
        require(calendar_count<=6000,'Calendar exceeds reviewed collector bound')
        probes={i:p.get_candles_frame(i,calendar_count,True) for i in ('KOSPI','KOSDAQ')}
        calendars=[set(f.loc[pd.to_numeric(f.close,errors='coerce').gt(0),'date']) for f in probes.values()]
        require(calendars[0]==calendars[1] and len(calendars[0])>=2,'Both market calendars must agree')
        sessions=sorted(calendars[0]);require(sessions[-1]==cutoff,'Cutoff is not the latest actual completed session; use the date shown by the provider')
        pending_dates=[]
        for source in manifest['sources']:
            contract=source['sourceRecord']['validation_result'].get('krPublication',{})
            if contract.get('phase')=='PRELIMINARY':pending_dates.append(contract['asOfDate'])
        plans=incremental_plan(dates,universe,sessions,overlap,pending_dates,
                               refresh_symbols=refresh_symbols,refresh_overlap=refresh_overlap)
        atomic(run/'collection-plan.json',json.dumps({'plans':plans,'lastActualPriceDates':last_price,'excludedSymbols':sorted(exclusions),
                                                      'adjustedRefreshSymbols':sorted(set(refresh_symbols))},ensure_ascii=False,indent=2).encode())
        publication=publication_evidence(p,sessions,datetime.now(timezone.utc).isoformat())
        expected=[];missing=[];price_excluded=[];corrections=[];refresh_failures=[];collected_dates={};refresh=set(refresh_symbols)
        for n,plan in enumerate(plans):
            symbol=plan['symbol'];file=run/'checkpoints'/f'{symbol}.csv';receipt=file.with_suffix('.json')
            key=sha(json.dumps({'plan':plan,'baseline':BASELINE_SHA,'phase':publication['phase'],'version':VERSION},sort_keys=True).encode())
            if file.exists() and receipt.exists():
                saved=json.loads(receipt.read_text());require(saved['key']==key,'Checkpoint parameters changed; use a new run ID')
                checked(file.read_bytes(),saved);frame=read_frame(file)
            else:
                try:
                    p.TARGET_COUNT=p.FLOW_COUNT=plan['providerSessions'];p._stage_frames.clear()
                    frame=p.build_symbol_frame(symbol)
                    # Stock exact facts are fetched from the shared official market/day service, without price substitution.
                    exact=p.official_symbol_frame(symbol,plan['start'].replace('-',''),cutoff.replace('-',''),symbol in p.ETF_SET)
                    if symbol not in p.ETF_SET and not exact.empty:
                        frame=frame.drop(columns=[c for c in exact.columns if c!='date' and c in frame],errors='ignore').merge(exact,on='date',how='left',validate='one_to_one')
                        for src,dst in [('krxMarketCap','marketCap'),('krxListedShares','listedShares'),('krxTradingValue','tradingValue')]:
                            values=pd.to_numeric(frame[src],errors='coerce');mask=values.notna();frame.loc[mask,dst]=values[mask]
                        frame.loc[pd.to_numeric(frame['marketCap'],errors='coerce').gt(0),'marketCapSource']='KRX_STOCK'
                        frame.loc[pd.to_numeric(frame['krxTradingValue'],errors='coerce').notna(),'tradingValueSource']='KRX_STOCK'
                    frame=frame.loc[frame.date.between(plan['start'],cutoff)].copy()
                    require(not frame.duplicated(['symbol','date']).any(),'Duplicate symbol/date')
                    latest=frame.loc[frame.date.eq(cutoff)]
                    if latest.empty or not pd.to_numeric(latest.close,errors='coerce').gt(0).all():
                        price_excluded.append({'symbol':symbol,'reason':'NO_POSITIVE_PRICE_ON_TARGET_SESSION','lastActualPriceDate':last_price.get(symbol)})
                        if symbol in refresh:refresh_failures.append({'symbol':symbol,'reason':'REFRESH_TARGET_PRICE_EXCLUDED'})
                        continue
                    require(set(plan['missingSessions'])<=set(frame.date),'Requested missing sessions remain unfilled; distinguish suspension/listing using provider evidence')
                    quality=p._completion_quality(frame,symbol);require(quality['ok'],'Existing collector quality contract failed')
                    market='ETF' if symbol in p.ETF_SET else metadata[symbol]['market']
                    ready=publication['markets'].get(market)
                    require(ready,'Unrecognized configured market')
                    if ready['status']=='EXACT_READY':
                        require(pd.to_numeric(frame.loc[frame.date.eq(cutoff),'marketCap'],errors='coerce').gt(0).all(),'Published KRX current market cap missing')
                    else:
                        frame.loc[frame.date.eq(cutoff),'marketCapSource']='PENDING_PUBLICATION'
                    raw=frame_csv(frame);atomic(file,raw);atomic(receipt,json.dumps({'key':key,'bytes':len(raw),'sha256':sha(raw),'quality':quality},ensure_ascii=False).encode())
                except Exception:
                    missing.append({'symbol':symbol,'reason':'COLLECTION_OR_COVERAGE_FAILED'})
                    if symbol in refresh:refresh_failures.append({'symbol':symbol,'reason':'REFRESH_COLLECTION_FAILED'})
                    continue
            if plan['adjustedRefresh']:
                # The plan is a request, not evidence. Only dates actually present in the
                # collected frame, backed by a non-empty checkpoint file, prove coverage.
                window=refresh_window(plan);frame_dates={str(d) for d in frame.date}
                absent=[d for d in window if d not in frame_dates]
                if len(window)<MIN_ADJUSTED_REFRESH or absent:
                    refresh_failures.append({'symbol':symbol,'reason':'REFRESH_COVERAGE_INCOMPLETE',
                                             'windowSessions':len(window),'missingCount':len(absent),
                                             'missingSessions':absent[:10]});continue
                if not file.exists() or file.stat().st_size==0 or not receipt.exists():
                    refresh_failures.append({'symbol':symbol,'reason':'REFRESH_CHECKPOINT_MISSING'});continue
                collected_dates[symbol]=sorted(frame_dates)
            for row in frame.to_dict('records'):
                old=old_prices.get((symbol,row['date']),{})
                for field in ('open','high','low','close'):
                    if field in old and pd.notna(row.get(field)) and abs(float(old[field])-float(row[field]))>1e-8:
                        corrections.append({'symbol':symbol,'date':row['date'],'field':field,'before':old[field],'after':str(row[field]),'provider':'TOSS_ADJUSTED_CANDLE','checkpointSha256':sha(file.read_bytes())})
            expected.append(file)
            if (n+1)%50==0:print(f'수집 {n+1}/{len(plans)}; 누락 {len(missing)}; 당일 가격 제외 {len(price_excluded)}; 수정주가 변경 {len(corrections)}',flush=True)
        # Index collection is independently bounded to earliest required delta; full baseline is kept for all indicators.
        first=min(p['start'] for p in plans)
        for symbol,frame in probes.items():
            frame=frame.loc[frame.date.ge(first)].copy();frame['symbol']=symbol;frame['name']=symbol;frame['market']='INDEX';frame['securityType']='INDEX';frame['priceSource']='TOSS_MARKET_INDICATOR'
            flow=p.get_market_investor_flow_frame(symbol,sum(d>=first for d in sessions));frame=p.merge_on_date(frame,[flow]);frame['tradingValue']=0;frame['tradingValueSource']='NOT_APPLICABLE_INDEX';frame['investorValueSource']='TOSS_MARKET_INDICATOR_KRW'
            file=run/'checkpoints'/f'{symbol}.csv';atomic(file,frame_csv(frame));expected.append(file)
        # VKOSPI is evidence-or-fallback, never a completeness gate: a missing key or a
        # failed/partial collection leaves no VKOSPI delta member and the run stays
        # complete on the engine's labelled realized-volatility proxy.
        vkospi_file,vkospi_evidence=vkospi_checkpoint(
            run,first,cutoff,sessions,p.fetch_vkospi_frame,
            redact=(os.environ.get('DATA_GO_KR_SERVICE_KEY') or '',))
        if vkospi_file is not None:expected.append(vkospi_file)
        # A checkpoint lost after collection (full temporary storage, interrupted copy) must
        # not ride along as verified coverage: drop it from the delta and from the evidence.
        present=[]
        for f in expected:
            symbol=f.stem
            if f.exists() and f.stat().st_size>0:present.append(f);continue
            if symbol=='VKOSPI':
                vkospi_evidence.update(status='UNAVAILABLE',failureReason='VKOSPI_CHECKPOINT_MISSING')
            elif symbol in refresh:
                collected_dates.pop(symbol,None)
                if not any(x['symbol']==symbol for x in refresh_failures):
                    refresh_failures.append({'symbol':symbol,'reason':'REFRESH_CHECKPOINT_MISSING'})
            elif symbol not in {m['symbol'] for m in missing}:
                missing.append({'symbol':symbol,'reason':'CHECKPOINT_MISSING'})
        expected=present
        atomic(run/'corrections.json',json.dumps(corrections,ensure_ascii=False,indent=2).encode())
        # A restatement leaves quarantine only when every changed pair sits inside a requested
        # adjusted-refresh window of at least MIN_ADJUSTED_REFRESH sessions that was actually
        # collected, as proven by the checkpoint-backed dates above.
        correction_review=review_adjusted_corrections(corrections,plans,collected_dates=collected_dates)
        atomic(run/'correction-review.json',json.dumps(correction_review,ensure_ascii=False,indent=2).encode())
        complete=not missing and not refresh_failures and (not corrections or correction_review['accepted'])
        archive=run/'delta.zip';buf=io.BytesIO();entries=[]
        with zipfile.ZipFile(buf,'w',zipfile.ZIP_DEFLATED) as z:
            for f in expected:
                raw=f.read_bytes();z.writestr(f.name,raw);entries.append({'name':f.name,'bytes':len(raw),'sha256':sha(raw)})
        atomic(archive,buf.getvalue())
        targets=[s for s in universe if s not in {x['symbol'] for x in price_excluded}]
        result={'version':VERSION,'history_backend':'drive','result_backend':'drive','publish_dashboard':False,
                'baselineVersion':'screening_history_baseline_20261107_v1','baselineSha256':BASELINE_SHA,
                'orderedSourceHashes':[s['sha256'] for s in manifest['sources']],'parentManifestSha256':BASELINE_SHA,
                'runId':run_id,'createdAt':created,'codeCommit':os.environ.get('CLOUDTREND_CODE_COMMIT','UNKNOWN'),
                'codeHashes':code_hashes,'rulesVersion':'repository-official-engine','mode':'SCREENING','complete':complete,
                'actualLatestPriceDate':cutoff,'cutoffDateInclusive':cutoff,'requestedSymbols':targets,
                'excludedSymbols':sorted(exclusions),'missingPriceExcludedSymbols':price_excluded,'missingSymbols':[m['symbol'] for m in missing],
                'missingSymbolCount':len(missing),'missingIndexSymbols':[], 'correctionCount':len(corrections),
                'correctionReview':correction_review,
                'adjustedRefreshSymbols':sorted(set(refresh_symbols)),'adjustedRefreshWindow':refresh_overlap if refresh_symbols else 0,
                'adjustedRefreshFailures':refresh_failures,
                'adjustedRefreshCoverage':{s:len(set(collected_dates[s])&set(refresh_window(next(p for p in plans if p['symbol']==s)))) for s in sorted(collected_dates)},
                'latestKrxPublicationPending':publication['phase']=='PRELIMINARY','latestKrxPendingDate':cutoff if publication['phase']=='PRELIMINARY' else None,
                'krxPublicationEvidence':publication,'vkospiEvidence':vkospi_evidence,'deltaMembers':entries,
                'files':[{'name':'delta.zip','bytes':archive.stat().st_size,'sha256':sha(archive.read_bytes())}],
                'promotionStatus':'DISABLED_PREVIEW_NO_LATEST_POINTER'}
        atomic(run/('complete-manifest.json' if complete else 'incomplete-manifest.json'),json.dumps(result,ensure_ascii=False,indent=2).encode())
        print(f'완료={complete}, 가격 제외={len(price_excluded)}, 누락={len(missing)}, 수정주가 변경 격리={len(corrections)}')
        return result
