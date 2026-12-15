/* NexusM: deliberately framework-free. All account and disk access stays in the host. */
(() => {
  'use strict';
  let interfaceReady=false;
  function reportStartupError(){
    if(interfaceReady)return;
    try{window.chrome?.webview?.postMessage({action:'uiStartupError',payload:{message:'The app interface could not start. Reload the window to try again.'}});}catch{}
  }
  window.addEventListener('error',reportStartupError);
  window.addEventListener('unhandledrejection',reportStartupError);
  const $ = (selector, scope = document) => scope.querySelector(selector);
  const $$ = (selector, scope = document) => [...scope.querySelectorAll(selector)];
  const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const pending = new Map();
  let sequence = 0;
  let state = {games:[],mods:[],downloads:[],downloadUpdates:[],settings:{yourGamesOnly:true},user:null};
  // A single game criterion: only activeGame, exclude excludedGame, or neither for all games.
  let activeGame = null, excludedGame = null, filter = 'all', currentPage = 'library', detail = null, detailTab = 'files', detailToken = 0, modalConfig = null;
  let selectedFiles = new Set();
  let fileBatch = null;
  const selectedMods = new Set(), batchCandidates = new Map();
  let preparingBatch = false;
  let filePreviews = new Map();
  let lastFocus = null, lastNotice = null;
  let loadingLibrary = false, refreshPromise = null;
  let downloadFolderDraft = null;
  let queueSettingsDraft = null, queueSettingsRevision = 0, queueSettingsSaving = false;
  const queueSettingFields = {maxParallelDownloads:['queue-parallel',2],maxDownloadRetries:['queue-retries',3],downloadTimeoutSeconds:['queue-timeout',90],retryDelaySeconds:['queue-retry-delay',2],resumeDownloadsOnStartup:['queue-resume',true]};
  let activeDownloadUpdate = null, downloadUpdateBusy = false, checkingDownloadUpdates = false;
  const shownDownloadUpdates = new Set();
  const renderedHtml=new WeakMap();
  const downloadCards=new Map();
  const downloadProgressFields=new Set(['id','status','bytes','total','downloadedBytes','totalBytes','receivedBytes','speed','progress']);
  let librarySignature='',gamesSignature='',downloadsSignature='',settingsSignature='';
  let gameNames=new Map(),gameModCounts=new Map(),scopedLibrary=[];
  const dateFormatter=new Intl.DateTimeFormat(undefined,{day:'numeric',month:'short',year:'numeric'});
  const timeFormatter=new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit'});
  const dateTimeFormatter=new Intl.DateTimeFormat(undefined,{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'});
  const dateCells=new Map();
  function setElementHtml(element,html){if(renderedHtml.get(element)!==html){element.innerHTML=html;renderedHtml.set(element,html);}}
  function setHtml(selector,html){setElementHtml($(selector),html);}

  function rpc(action, payload = {}) {
    const bridge = window.chrome?.webview;
    if (!bridge) return Promise.reject(new Error('Open NexusM.exe to connect to Nexus and use local files.'));
    const id = String(++sequence);
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('This request is taking longer than expected. Please try again.')); }, ['refresh','initialize','importData','startBatchDownload','checkDownloadUpdates'].includes(action) ? 180000 : 90000);
      pending.set(id,{resolve,reject,timer});
      bridge.postMessage({id,action,payload});
    });
  }
  function receive(message) {
    let msg = message;
    if (typeof msg === 'string') {try {msg=JSON.parse(msg);}catch{return;}}
    if (!msg) return;
    if (msg.id != null && pending.has(String(msg.id))) {
      const task=pending.get(String(msg.id));pending.delete(String(msg.id));clearTimeout(task.timer);
      if(msg.ok === false || msg.error) task.reject(new Error(typeof msg.error==='object' ? msg.error.message : msg.error || 'The request failed.'));
      else task.resolve(msg.result);
    }
    if(msg.event==='state') setState(msg.data);
    if(msg.event==='download' || msg.event==='downloadProgress') {
      if(msg.data?.downloads) setState(msg.data);
      else if(msg.data?.id){
        const id=String(msg.data.id),i=state.downloads.findIndex(d=>String(d.id)===id);
        const previous=state.downloads[i],download={...previous,...msg.data};
        const downloads=state.downloads.slice();
        if(previous)downloads[i]=download;else downloads.unshift(download);
        state.downloads=downloads;downloadsSignature=null;
        const card=downloadCards.get(id);
        if(msg.event==='downloadProgress'&&card&&previous?.status==='downloading'&&download.status==='downloading'&&Object.keys(msg.data).every(key=>downloadProgressFields.has(key))){
          renderDownloadTransfer(card,download);return;
        }
        renderDownloads();renderCounts();refreshFileDownloadFlags();
        reconcileBatchSelection();renderBatchControls();
      }
    }
    if(msg.event==='error') toast(msg.data?.message || msg.data || 'Something went wrong.',true);
    if(msg.event==='notice') toast(msg.data?.message || msg.data);
    if(msg.event==='refreshProgress'){state.refreshProgress=msg.data||{};renderRefresh();}
  }
  window.chrome?.webview?.addEventListener('message',e=>receive(e.data));

  function toast(message,error=false) {
    if(!message)return;
    const el=document.createElement('div');el.className=`toast${error?' error':''}`;
    el.innerHTML=`${icon(error?'info':'check')}<span>${esc(message)}</span><button class="icon-button" aria-label="Dismiss notification">${icon('close')}</button>`;
    $('.toasts').append(el);el.querySelector('button').addEventListener('click',()=>el.remove());
    setTimeout(()=>el.remove(),error?16000:8000);
  }
  async function run(action,payload={},button=null,success=null) {
    if(button){button.disabled=true;button.classList.add('busy');}
    try {const result=await rpc(action,payload);consume(result);if(success)toast(success);return result;}
    catch(error){toast(error.message,true);return null;}
    finally{if(button){button.disabled=false;button.classList.remove('busy');}renderDownloadControls();}
  }
  function renderRefresh(){
    const progress=state.refreshProgress||{},running=progress.running===true||!!refreshPromise;
    const busy=loadingLibrary||running,button=$('#refresh-button'),status=$('#refresh-status');
    button.disabled=busy;button.classList.toggle('busy',busy);button.setAttribute('aria-busy',String(busy));
    const done=Number(progress.done||0),total=Number(progress.total||0);
    $('#refresh-button span').textContent=running?(progress.phase==='connecting'?'Connecting to Nexus…':total?`Checking ${done} / ${total}…`:'Checking for updates…'):loadingLibrary?'Loading library…':'Check for updates';
    status.classList.toggle('hidden',!running);
    status.textContent=running?(progress.message||'Checking your saved mods. You can keep browsing your library.'):'';
  }
  function checkUpdates(action='refresh',payload={}){
    if(refreshPromise)return refreshPromise;
    if(state.refreshProgress?.running===true)return Promise.resolve();
    refreshPromise=(async()=>{
      try{consume(await rpc(action,payload));}
      catch(error){toast(error.message,true);}
      finally{refreshPromise=null;state.refreshProgress={...state.refreshProgress,running:false};renderRefresh();}
    })();
    renderRefresh();return refreshPromise;
  }
  async function loadLibrary(){
    loadingLibrary=true;renderRefresh();
    try{
      consume(await rpc('getState'));
      if(state.user||state.settings.hasApiKey)await checkUpdates('initialize');
    }catch(error){toast(error.message,true);}
    finally{loadingLibrary=false;renderRefresh();}
  }
  function consume(result) {
    const next=result?.state??result;
    if(next&&['games','mods','downloads','downloadUpdates','settings','user','fileDownloads','lastCheckedAt','refreshProgress','clearingDownloadFolder','notice'].some(key=>Object.prototype.hasOwnProperty.call(next,key)))setState(next);
  }
  function setState(next) {
    if(!next || typeof next!=='object')return;
    state={...state,...next,settings:{...state.settings,...next.settings}};
    state.games=Array.isArray(state.games)?state.games:[];state.mods=Array.isArray(state.mods)?state.mods:[];state.downloads=Array.isArray(state.downloads)?state.downloads:[];
    state.downloadUpdates=Array.isArray(state.downloadUpdates)?state.downloadUpdates:[];
    if(activeGame&&!state.games.some(g=>gameDomain(g)===activeGame))activeGame=null;
    if(excludedGame&&!state.games.some(g=>gameDomain(g)===excludedGame))excludedGame=null;
    const nextGames=JSON.stringify(state.games);
    const gamesChanged=nextGames!==gamesSignature;
    const nextLibrary=JSON.stringify([nextGames,state.settings.yourGamesOnly,state.mods.map(mod=>[modDomain(mod),modId(mod),mod.name,mod.version,mod.author,mod.uploaded_by,picture(mod),timestamp(updated(mod)),timestamp(downloaded(mod)),needsReview(mod),timestamp(mod.reviewedAt)>0])]);
    const libraryChanged=nextLibrary!==librarySignature;
    const nextDownloads=JSON.stringify([state.downloads,state.downloadUpdates,state.settings.resumeDownloadsOnStartup!==false]),nextSettings=JSON.stringify([state.settings,state.user,state.clearingDownloadFolder]);
    reconcileBatchSelection();
    if(libraryChanged){
      librarySignature=nextLibrary;gamesSignature=nextGames;
      gameNames=new Map(state.games.map(game=>[gameDomain(game),game.name]));gameModCounts=new Map();
      for(const mod of state.mods){const domain=modDomain(mod);gameModCounts.set(domain,(gameModCounts.get(domain)||0)+1);}
      scopedLibrary=state.settings.yourGamesOnly===false?state.mods:state.mods.filter(mod=>gameNames.has(modDomain(mod)));
      renderGames();renderMods();
    }else renderCheckDate();
    if(nextDownloads!==downloadsSignature||gamesChanged){downloadsSignature=nextDownloads;renderDownloads();}
    if(nextSettings!==settingsSignature){settingsSignature=nextSettings;renderSettings();}
    renderCounts();renderRefresh();renderDownloadControls();refreshFileDownloadFlags();
    if(next.notice&&next.notice!==lastNotice)toast(next.notice);
    lastNotice=next.notice||null;
    maybeShowDownloadUpdate();
  }
  const gameDomain = game => String(game.domain ?? game.domain_name ?? game.gameDomain ?? game.id ?? '');
  const modDomain = mod => String(mod.gameDomain ?? mod.game_domain_name ?? mod.gameDomainName ?? mod.domain ?? '');
  const modId = mod => Number(mod.modId ?? mod.mod_id ?? mod.id);
  const fileId = file => Number(file.fileId ?? file.file_id ?? file.id);
  const modKey = mod => `${modDomain(mod)}:${modId(mod)}`;
  const batchFingerprint = mod => JSON.stringify([mod.version,timestamp(updated(mod))]);
  const queuedStatuses = new Set(['queued','authorizing','retrying','downloading','waiting-authorization','awaiting-authorization','waiting','awaiting_authorization']);
  const queuedModKeys = () => new Set(state.downloads.filter(download=>queuedStatuses.has(download.status||'queued')).map(modKey));
  function reconcileBatchSelection(){
    if(!batchCandidates.size&&!selectedMods.size)return;
    const mods=new Map(state.mods.map(mod=>[modKey(mod),mod]));
    const queuedMods=queuedModKeys();
    for(const [key,candidate] of batchCandidates){
      const mod=mods.get(key);
      if(!mod||candidate.fingerprint!==batchFingerprint(mod)||queuedMods.has(key)){
        batchCandidates.delete(key);selectedMods.delete(key);
      }
    }
    for(const key of selectedMods)if(!mods.has(key)||queuedMods.has(key))selectedMods.delete(key);
  }
  function renderBatchControls(){
    const checking=[...batchCandidates.values()].filter(candidate=>candidate.status==='checking').length;
    const clearing=state.clearingDownloadFolder===true;
    const label=preparingBatch?'Preparing downloads…':`Download selected (${selectedMods.size})`;
    for(const button of [$('#download-selected-mods'),$('#floating-download-selected-mods')]){
      button.disabled=preparingBatch||clearing||checking>0||selectedMods.size===0;
      button.classList.toggle('busy',preparingBatch);button.setAttribute('aria-busy',String(preparingBatch));
      const text=$('span',button)||button;if(text.textContent!==label)text.textContent=label;
    }
    $('#clear-mod-selection').disabled=preparingBatch||(!selectedMods.size&&!checking);
    $('#batch-selection').classList.toggle('hidden',state.mods.length===0);
    let visibleSelected=0;
    const queuedMods=queuedModKeys();
    for(const input of $$('[data-select-mod]')){
      const key=input.dataset.selectMod,candidate=batchCandidates.get(key),pendingCheck=candidate?.status==='checking';
      const queued=queuedMods.has(key);
      const checked=selectedMods.has(key)||pendingCheck,disabled=preparingBatch||clearing||pendingCheck||queued||candidate?.status==='ineligible';
      if(input.checked!==checked)input.checked=checked;if(input.disabled!==disabled)input.disabled=disabled;
      input.setAttribute('aria-busy',String(pendingCheck));
      const row=input.closest('tr');row.classList.toggle('selected-for-download',selectedMods.has(key));
      const tone=queued?'queued':pendingCheck?'checking':candidate?.status==='ineligible'?'choice':candidate?.status==='failed'?'failed':'';
      const message=queued?'In download queue':pendingCheck?'Checking files…':tone?candidate.reason||'Open to choose files':'';
      const status=$('.batch-mod-status',row);if(status.textContent!==message)status.textContent=message;status.classList.toggle('hidden',!message);
      if(status.dataset.tone!==tone)status.dataset.tone=tone;
      const title=message||(candidate?.eligible?`Download ${candidate.name||'the main file'}`:'Check files and select this mod for download');
      if(input.title!==title)input.title=title;
      const target=input.closest('label');if(target.title!==title)target.title=title;
      if(selectedMods.has(key))visibleSelected++;
    }
    const hidden=selectedMods.size-visibleSelected;
    const message=checking?`Checking ${checking} ${checking===1?'mod':'mods'}…`:hidden?`${hidden} selected ${hidden===1?'mod is':'mods are'} hidden by the current filters.`:'';
    if($('#batch-selection-status').textContent!==message)$('#batch-selection-status').textContent=message;
    renderFloatingDownload();
  }
  function renderFloatingDownload(){
    const visible=currentPage==='library'&&!detail&&selectedMods.size>0&&$('#download-selected-mods').getBoundingClientRect().bottom<=0;
    $('#floating-download-selected-mods').classList.toggle('hidden',!visible);
    document.body.classList.toggle('floating-download-visible',visible);
  }
  async function selectModForDownload(input){
    const key=input.dataset.selectMod;
    if(preparingBatch||state.clearingDownloadFolder||queuedModKeys().has(key)){renderBatchControls();return;}
    if(!input.checked){selectedMods.delete(key);renderBatchControls();return;}
    const mod=state.mods.find(mod=>modKey(mod)===key);if(!mod)return;
    const checking=[...batchCandidates.values()].filter(candidate=>candidate.status==='checking').length;
    if(selectedMods.size+checking>=100){toast('Select up to 100 mods per download batch.',true);renderBatchControls();return;}
    const cached=batchCandidates.get(key);
    if(cached?.eligible&&cached.status==='eligible'){selectedMods.add(key);renderBatchControls();return;}
    const candidate={status:'checking',fingerprint:batchFingerprint(mod)};
    batchCandidates.set(key,candidate);renderBatchControls();
    try{
      const result=await rpc('getBatchDownloadCandidates',{mods:[{gameDomain:modDomain(mod),modId:modId(mod)}]});
      if(batchCandidates.get(key)!==candidate)return;
      const checked=result?.candidates?.find(row=>modKey(row)===key);
      if(!checked)throw new Error('The file list could not be checked. Try selecting this mod again.');
      const status=checked.status||(checked.eligible?'eligible':'ineligible');
      if(status==='alreadyQueued')batchCandidates.delete(key);
      else batchCandidates.set(key,{...checked,status,fingerprint:candidate.fingerprint});
      if(checked.eligible&&status==='eligible')selectedMods.add(key);
      else if(status==='failed')toast(checked.reason||'The file list could not be checked. Try again.',true);
    }catch(error){
      if(batchCandidates.get(key)!==candidate)return;
      batchCandidates.set(key,{...candidate,status:'failed',reason:error.message});toast(error.message,true);
    }finally{renderBatchControls();}
  }
  function clearModSelection(){
    if(preparingBatch)return;
    selectedMods.clear();for(const [key,candidate] of batchCandidates)if(candidate.status==='checking')batchCandidates.delete(key);
    renderBatchControls();
  }
  async function downloadSelectedMods(){
    if(preparingBatch||state.clearingDownloadFolder||!selectedMods.size||[...batchCandidates.values()].some(candidate=>candidate.status==='checking'))return;
    const requested=new Set(selectedMods),mods=state.mods.filter(mod=>requested.has(modKey(mod))).map(mod=>({gameDomain:modDomain(mod),modId:modId(mod)}));
    preparingBatch=true;renderBatchControls();
    try{
      const result=await rpc('startBatchDownload',{mods});consume(result);
      const batch=result?.batch;if(!batch)throw new Error('The download batch could not be prepared. Try again.');
      for(const candidate of batch.candidates||[]){
        const key=modKey(candidate);if(!requested.has(key))continue;
        const mod=state.mods.find(mod=>modKey(mod)===key);if(!mod)continue;
        if(['queued','alreadyQueued'].includes(candidate.status))batchCandidates.delete(key);
        else batchCandidates.set(key,{...candidate,fingerprint:batchFingerprint(mod)});
        if(['queued','alreadyQueued','ineligible'].includes(candidate.status))selectedMods.delete(key);
      }
      reconcileBatchSelection();
      const queued=Number(batch.queued)||0,skipped=Number(batch.skipped)||0,failed=Number(batch.failed)||0;
      toast(`${queued} ${queued===1?'mod':'mods'} added to the download queue.${skipped?` ${skipped} skipped.`:''}${failed?` ${failed} could not be queued. Select Download selected to retry.`:''}`,failed>0);
    }catch(error){toast(error.message,true);}
    finally{preparingBatch=false;renderBatchControls();}
  }
  function libraryMods(){return scopedLibrary;}
  const gameName = domain => gameNames.get(domain) || domain || 'Nexus Mods';
  const picture = mod => mod.pictureUrl ?? mod.picture_url ?? mod.imageUrl ?? '';
  const imageUrl = value => {try {const url=new URL(String(value));return url.protocol==='https:'||url.protocol==='http:'?url.href:'';}catch{return '';}};
  const updated = mod => mod.updatedAt ?? mod.updated_timestamp ?? mod.updated_time;
  const downloaded = mod => mod.lastDownloadedAt ?? mod.downloadedAt ?? mod.last_downloaded;
  function timestamp(value){
    if(value==null||value==='')return 0;
    const number=Number(value),at=Number.isFinite(number)?number*(number<1e12?1000:1):Date.parse(value);
    return at>0&&at<=8640000000000000?at:0;
  }
  function needsReview(mod){return mod.needsReview!=null?Boolean(mod.needsReview):timestamp(updated(mod))>Math.max(timestamp(downloaded(mod)),timestamp(mod.reviewedAt));}
  function date(value,withTime=false){const t=timestamp(value);if(!t)return 'Not recorded';return (withTime?dateTimeFormatter:dateFormatter).format(t);}
  function dateCell(value){const t=timestamp(value);if(!t)return '<span class="muted">Not recorded</span>';if(dateCells.has(t))return dateCells.get(t);const html=`${esc(dateFormatter.format(t))}<span>${esc(timeFormatter.format(t))}</span>`;if(dateCells.size>=8192)dateCells.clear();dateCells.set(t,html);return html;}
  function bytes(n){n=Number(n);if(!Number.isFinite(n)||n<=0)return '—';if(n<1024)return `${n} B`;const units=['KB','MB','GB','TB'];let i=-1;do{n/=1024;i++;}while(n>=1024&&i<units.length-1);return `${n.toFixed(n<10?1:0)} ${units[i]}`;}
  function shortName(name){return String(name||'M').split(/[\s_-]+/).filter(Boolean).slice(0,2).map(x=>x[0]).join('').toUpperCase();}
  function modUrl(mod){return imageUrl(mod.url)||`https://www.nexusmods.com/${encodeURIComponent(modDomain(mod))}/mods/${modId(mod)}`;}
  async function openUrl(url){if(!imageUrl(url))return;await run('openUrl',{url});}
  function navigate(page){if(!['library','downloads','settings'].includes(page))return;currentPage=page;$$('.page').forEach(el=>el.classList.toggle('active',el.id===`page-${page}`));$$('.nav-item').forEach(el=>{const active=el.dataset.page===page;el.classList.toggle('active',active);if(active)el.setAttribute('aria-current','page');else el.removeAttribute('aria-current');});document.documentElement.scrollTop=0;renderFloatingDownload();scheduleFloatingDownload();}

  function renderCounts(){
    $('#library-count').textContent=libraryMods().length;
    $('#game-count').textContent=state.games.length;
    const completed=state.downloads.filter(d=>d.status==='completed').length;
    const active=state.downloads.filter(d=>queuedStatuses.has(d.status||'queued')).length;
    const downloads=$('#download-count'),total=state.downloads.length;
    const summary=`${completed} downloaded, ${active} active, ${total} ${total===1?'entry':'entries'}`;
    downloads.textContent=completed;downloads.title=summary;
    if($('#downloads-summary').textContent!==summary)$('#downloads-summary').textContent=summary;
    renderSidebarDownloads(completed,total);
    const name=state.user?.name || state.user?.username;
    setHtml('#account',`<span class="avatar">${esc(name?shortName(name):'N')}</span><div><strong>${esc(name || 'Not connected')}</strong><small>${name?(state.user.isPremium?'Premium account':'Free account'):'Connect your Nexus account'}</small></div><button class="icon-button" data-page="settings" aria-label="Account settings">${icon('settings')}</button>`);
  }
  function renderSidebarDownloads(completed,total){
    let downloading=0,queued=0,preparing=0,retrying=0,attention=0,cancelled=0;
    for(const download of state.downloads){
      const status=download.status||'queued';
      if(status==='downloading')downloading++;
      else if(status==='queued')queued++;
      else if(status==='retrying')retrying++;
      else if(['failed','interrupted'].includes(status))attention++;
      else if(['cancelled','canceled'].includes(status))cancelled++;
      else if(queuedStatuses.has(status)){if(download.needsUser)attention++;else preparing++;}
    }
    const pending=[queued?`${queued} queued`:'',preparing?`${preparing} preparing`:'',retrying?`${retrying} retrying`:''].filter(Boolean);
    const details=[...pending,attention?`${attention} ${attention===1?'needs':'need'} attention`:'',cancelled?`${cancelled} cancelled`:''].filter(Boolean);
    const summary=total?`Downloads: ${downloading} downloading, ${completed} of ${total} ${total===1?'file':'files'} done${details.length?`, ${details.join(', ')}`:''}.`:'Downloads: No downloads in queue.';
    const button=$('#sidebar-download-summary');
    button.classList.toggle('hidden',total===0);
    button.classList.toggle('has-active-downloads',downloading>0);
    if(button.getAttribute('aria-label')!==summary){button.setAttribute('aria-label',summary);button.title=summary;}
    const text=(selector,value)=>{const element=$(selector);if(element.textContent!==value)element.textContent=value;};
    text('#sidebar-downloading-count',String(downloading));text('#sidebar-done-count',String(completed));text('#sidebar-download-total',`/ ${total}`);
    text('#sidebar-download-pending',pending.join(' · '));$('#sidebar-download-pending').classList.toggle('hidden',!pending.length);
    text('#sidebar-download-attention-count',String(attention));$('#sidebar-download-attention').classList.toggle('hidden',attention===0);
    text('#sidebar-download-attention .sidebar-download-label',attention===1?'needs attention':'need attention');
    text('#sidebar-download-cancelled',cancelled?`${cancelled} cancelled`:'');$('#sidebar-download-cancelled').classList.toggle('hidden',cancelled===0);
    text('#sidebar-download-status',summary);
    const progress=$('#sidebar-download-progress');if(progress.max!==(total||1))progress.max=total||1;if(progress.value!==completed)progress.value=completed;
    const navigation=$('.nav-item[data-page="downloads"]');if(navigation.title!==(total?summary:'Downloads'))navigation.title=total?summary:'Downloads';
  }
  function renderGames(){
    const total=libraryMods().length,allGames=!activeGame&&!excludedGame;
    const focused=document.activeElement?.closest('#game-strip button');
    const focusKey=focused?.hasAttribute('data-select-game')?'selectGame':focused?.hasAttribute('data-remove-game')?'removeGame':null;
    const focusDomain=focusKey?focused.dataset[focusKey]:null;
    setHtml('#game-strip',`<button class="game-card all-games ${allGames?'selected':''}" data-select-game="" data-game-filter-state="all" aria-label="Show all games. Clear the game filter." aria-pressed="${allGames}">${icon('library')}<strong>All games</strong><small>${total} ${total===1?'mod':'mods'}</small></button>`+
      state.games.map(g=>{
        const domain=gameDomain(g),img=imageUrl(g.imageUrl??g.image_url??g.tile_image??g.image),count=gameModCounts.get(domain)||0;
        const mode=activeGame===domain?'only':excludedGame===domain?'exclude':'all';
        const label=mode==='only'?`${g.name}. Only this game's mods. Click to exclude this game.`:mode==='exclude'?`${g.name}. Excluded. Click to show all games.`:`${g.name}. Click to show only this game's mods.`;
        const badge=mode==='all'?'':`<span class="game-filter-badge">${icon(mode==='exclude'?'exclude':'check')}${mode==='exclude'?'Excluded':'Only'}</span>`;
        return `<div class="game-card ${mode==='only'?'selected':mode==='exclude'?'excluded':''}"><button class="game-select" data-select-game="${esc(domain)}" data-game-filter-state="${mode}" aria-label="${esc(label)}" aria-describedby="game-filter-help" aria-pressed="${mode!=='all'}" title="${esc(g.name)} · ${count} mods · ${esc(label)}">${img?`<img src="${esc(img)}" alt="" loading="lazy"><span class="game-label">${esc(g.name)}</span>`:`<span class="game-fallback">${icon('game')}<span>${esc(g.name)}</span></span>`}${badge}</button><button class="game-remove" data-remove-game="${esc(domain)}" aria-label="Remove ${esc(g.name)} from your games" title="Remove from your games">×</button></div>`;
      }).join('')+
      `<button class="game-card add-game-card" id="game-strip-add">${icon('plus')}<span>Add a game</span></button>`);
    const summary=activeGame?`Only ${gameName(activeGame)}`:excludedGame?`All games except ${gameName(excludedGame)}`:'All games';
    const status=$('#game-filter-status'),text=`${summary} · ${state.settings.yourGamesOnly===false?'All imported mods':'Your games only'}`;
    if(status.textContent!==text)status.textContent=text;
    status.dataset.state=activeGame?'only':excludedGame?'exclude':'all';
    $('#clear-game-filter').classList.toggle('hidden',allGames);
    // Replacing the cards must not interrupt Enter/Space cycling or steal focus from search.
    if(focused&&!focused.isConnected){
      const replacement=focusKey?$$('#game-strip button').find(button=>button.dataset[focusKey]===focusDomain):$('#game-strip-add');
      (replacement||$('[data-select-game=""]')).focus({preventScroll:true});
    }
  }
  function cycleGameFilter(domain){
    if(!domain){activeGame=null;excludedGame=null;}
    else if(activeGame===domain){activeGame=null;excludedGame=domain;}
    else if(excludedGame===domain){activeGame=null;excludedGame=null;}
    else{activeGame=domain;excludedGame=null;}
    renderGames();renderMods();
  }
  function renderCheckDate(){$('#last-checked').textContent=state.lastCheckedAt?`Checked ${date(state.lastCheckedAt,true)}`:'Not checked yet';}
  function renderMods(){
    const library=libraryMods();
    const scoped=library.filter(m=>(!activeGame||modDomain(m)===activeGame)&&(!excludedGame||modDomain(m)!==excludedGame));
    const search=$('#mod-search').value.trim().toLowerCase();
    let mods=scoped.filter(m=>(filter!=='updates'||needsReview(m))&&(!search||`${m.name} ${m.author??m.uploaded_by??''} ${gameName(modDomain(m))}`.toLowerCase().includes(search)));
    const sort=$('#mod-sort').value;
    mods.sort((a,b)=>sort==='name'?String(a.name).localeCompare(String(b.name)):sort==='downloaded'?timestamp(downloaded(b))-timestamp(downloaded(a)):timestamp(updated(b))-timestamp(updated(a)));
    $('#mods-title').textContent=activeGame?gameName(activeGame):excludedGame?`All mods except ${gameName(excludedGame)}`:'All mods';
    $('#all-count').textContent=scoped.length;$('#updates-count').textContent=scoped.filter(needsReview).length;
    renderCheckDate();
    const emptyGame=!!activeGame&&scoped.length===0,empty=emptyGame||library.length===0;
    $('.table-toolbar').classList.toggle('hidden',state.mods.length===0);
    $('#your-games-only').setAttribute('aria-pressed',String(state.settings.yourGamesOnly!==false));
    $('#library-empty h3').textContent=emptyGame?`No mods imported for ${gameName(activeGame)}`:state.mods.length?'No mods from your games yet.':'No mods in your library';
    $('#library-empty p').innerHTML=emptyGame?'Game sync adds your favourites. To find mods downloaded in your browser, import this game’s Nexus download history. Check for updates only checks mods already in your library.':state.mods.length?'Add a game above or turn off <strong>Your games only</strong> to view all imported mods.':'Import your Nexus download history or add a mod link.';
    $('#empty-import').textContent=emptyGame?'Import this game’s history':'Import download history';
    $('#library-empty').classList.toggle('hidden',!empty);$('#mods-table-wrap').classList.toggle('hidden',empty);$('#table-footer').classList.toggle('hidden',empty);
    $('#visible-count').textContent=`${mods.length} of ${scoped.length} ${scoped.length===1?'mod':'mods'}`;
    const noResults=excludedGame?`No mods match this view while ${esc(gameName(excludedGame))} is excluded. <button class="text-button" data-clear-game-filter>Clear game filter</button>`:'No mods match this view. Try another game or search.';
    setHtml('#mods-body',mods.map(m=>{const img=imageUrl(picture(m));const review=needsReview(m),hasDownload=!!timestamp(downloaded(m)),reviewed=!!timestamp(m.reviewedAt);return `<tr tabindex="0" data-mod-key="${esc(modKey(m))}" aria-label="View ${esc(m.name)}"><td class="mod-select-cell"><label class="mod-select-target"><input type="checkbox" data-select-mod="${esc(modKey(m))}" aria-label="Select ${esc(m.name)} for download" aria-describedby="batch-mod-${esc(modKey(m))}"></label></td><td><div class="mod-cell">${img?`<img class="mod-thumb" src="${esc(img)}" loading="lazy" alt="">`:`<span class="mod-thumb fallback">${esc(shortName(m.name))}</span>`}<span><strong class="mod-name" title="${esc(m.name)}">${esc(m.name)}</strong><small class="mod-game">${esc(gameName(modDomain(m)))}${m.author?` · ${esc(m.author)}`:''}</small><small class="batch-mod-status hidden" id="batch-mod-${esc(modKey(m))}"></small></span></div></td><td data-label="Version" headers="mods-version"><span class="version-chip">${esc(m.version||'—')}</span></td><td class="table-date" data-label="Last downloaded" headers="mods-downloaded">${dateCell(downloaded(m))}</td><td class="table-date" data-label="Updated" headers="mods-updated">${dateCell(updated(m))}</td><td data-label="Status" headers="mods-status"><span class="badge ${review?'update':hasDownload||reviewed?'current':''}">${review?'Needs review':hasDownload?'Downloaded':reviewed?'Reviewed':'Unreviewed'}</span></td><td>${icon('chevron').replace('<svg','<svg class="row-chevron"')}</td></tr>`;}).join('') || `<tr><td colspan="7" class="no-results">${noResults}</td></tr>`);
    renderBatchControls();
  }
  function downloadMod(download){
    const gameDomain=modDomain(download).toLowerCase(),modId=Number(download.modId??download.mod_id);
    if(!/^[a-z0-9_-]{1,100}$/.test(gameDomain)||!Number.isSafeInteger(modId)||modId<=0)return null;
    return {gameDomain,modId,name:download.name||'Mod details'};
  }
  function renderDownloads(){
    const downloads=state.downloads,list=$('#downloads-list');
    downloadCards.clear();
    $('#clear-downloads-button').disabled=!downloads.some(d=>['completed','failed','cancelled','canceled','interrupted','waiting-authorization','awaiting-authorization','waiting','awaiting_authorization'].includes(d.status));
    if(!downloads.length){
      setElementHtml(list,`<div class="empty-state"><div class="empty-symbol">${icon('download')}</div><h3>No downloads</h3><p>Open a mod in your library and choose the files you want.<br>Your downloads will appear here.</p><div class="empty-actions"><button class="button" data-page="library">Back to my library</button></div></div>`);
      renderDownloadControls();return;
    }
    renderedHtml.delete(list);
    const cards=new Map($$('.download-card',list).map(card=>[card.dataset.downloadId,card]));
    for(const child of [...list.children])if(!child.classList.contains('download-card'))child.remove();
    downloads.forEach((d,index)=>{
      const id=String(d.id??`entry-${index}`);
      let card=cards.get(id);
      if(!card){
        card=document.createElement('article');card.className='download-card';card.dataset.downloadId=id;
        card.innerHTML='<div class="download-icon"></div><div class="download-info"><h3></h3><div class="download-meta"></div><div class="download-update-slot"></div><div class="download-progress-slot"></div><details class="download-log"><summary>Download log</summary><div class="download-log-content"></div></details></div><span class="download-status"></span><div class="download-actions"></div>';
      }
      downloadCards.set(id,card);
      cards.delete(id);
      const status=d.status||'queued',done=status==='completed',failed=['failed','cancelled','canceled','interrupted'].includes(status),waiting=['waiting-authorization','awaiting-authorization','waiting','awaiting_authorization'].includes(status);
      const labels={queued:'Queued',authorizing:'Authorizing',retrying:'Resuming',downloading:'Downloading',completed:'Downloaded',failed:'Failed',cancelled:'Cancelled',canceled:'Cancelled',interrupted:'Interrupted'};
      const update=done?state.downloadUpdates.find(update=>update.id===d.id):null;
      const attempt=Number(d.attempt),maxAttempts=Number(d.maxAttempts),retryAt=downloadTimestamp(d.retryAt);
      setElementHtml($('.download-icon',card),icon(done?'check':'download'));
      const name=d.name??d.fileName??d.filename??'Mod archive';if($('h3',card).textContent!==String(name))$('h3',card).textContent=name;
      setElementHtml($('.download-meta',card),`${esc(d.fileName??d.filename??gameName(d.gameDomain))}<span class="download-transfer-meta"></span>${Number.isInteger(attempt)&&attempt>0?`<br><span class="download-attempt">Attempt ${attempt}${Number.isInteger(maxAttempts)&&maxAttempts>=attempt?` of ${maxAttempts}`:''}</span>`:''}${status==='retrying'&&retryAt?`<br><span class="download-retry-time" data-retry-at="${retryAt}" title="${esc(date(d.retryAt,true))}"></span>`:''}${['failed','interrupted'].includes(status)&&retryAt?`<br><span class="download-retry-available" data-retry-at="${retryAt}" title="${esc(date(d.retryAt,true))}"></span>`:''}${waiting&&d.authorizationMessage?`<br><span>${esc(d.authorizationMessage)}</span>`:''}${status==='interrupted'&&d.resumeOnStartup?`<br><span class="download-recovery">${state.settings.resumeDownloadsOnStartup!==false?'Saved for recovery when connected.':'Automatic recovery is off. Use Retry to continue this saved download.'}</span>`:''}${d.error?`<br><span class="download-error">${esc(d.error)}</span>`:''}${d.errorCode?`<code class="download-error-code">${esc(d.errorCode)}</code>`:''}`);
      setElementHtml($('.download-update-slot',card),update?`<div class="download-update-note"><span class="badge update">Update available${update.version?`: ${esc(update.version)}`:''}</span><button class="text-button" data-review-download-update="${esc(d.id)}">Review update</button></div>`:'');
      renderDownloadTransfer(card,d);
      const label=$('.download-status',card);label.classList.toggle('completed',done);label.textContent=waiting?(d.needsUser?'Nexus needs attention':'Preparing download'):labels[status]||status;
      const retryRestriction=['failed','interrupted'].includes(status)&&retryAt?` data-retry-not-before="${retryAt}" title="Retry available after ${esc(date(d.retryAt,true))}"`:'';
      const hasMod=done&&downloadMod(d),savedFileId=Number(d.fileId);
      const detailsButton=hasMod?`<button class="button small" data-download-details="${esc(id)}">View file details</button>`:'';
      const redownloadButton=hasMod&&Number.isSafeInteger(savedFileId)&&savedFileId>0?`<button class="button small" data-retry-download="${esc(id)}" title="Download the same file again and keep the original archive">Redownload</button>`:'';
      setElementHtml($('.download-actions',card),done?`${detailsButton}${redownloadButton}<button class="icon-button" data-download-folder="${esc(d.id)}" aria-label="Show file in folder" title="Show file in folder">${icon('folder')}</button>`:failed?`<button class="button small" data-retry-download="${esc(d.id)}"${retryRestriction}>Retry</button>`:`${waiting?`<button class="button small" data-retry-download="${esc(d.id)}">Open Nexus</button>`:''}<button class="icon-button" data-cancel-download="${esc(d.id)}" aria-label="Cancel download" title="Cancel download">${icon('close')}</button>`);
      const events=Array.isArray(d.events)?d.events.filter(event=>event&&typeof event==='object').slice(-50):[];
      setElementHtml($('.download-log-content',card),events.length?`<ol>${events.map(event=>{const at=downloadTimestamp(event.time);return `<li>${at?`<time datetime="${esc(new Date(at).toISOString())}">${esc(date(at,true))}</time>`:''}${event.code?`<code>${esc(event.code)}</code>`:''}${esc(event.message)}</li>`;}).join('')}</ol>`:'<p class="download-log-empty">No events recorded yet.</p>');
      $('.download-log summary',card).textContent=`Download log${events.length?` (${events.length}${d.events.length>events.length?' latest':''})`:''}`;
      if(list.children[index]!==card){const focused=card.contains(document.activeElement)?document.activeElement:null;list.insertBefore(card,list.children[index]??null);focused?.focus({preventScroll:true});}
    });
    for(const card of cards.values())card.remove();
    renderRetryTimes();
    renderDownloadControls();
  }
  function renderDownloadTransfer(card,download){
    const current=Number(download.bytes??download.downloadedBytes??download.receivedBytes??0),total=Number(download.total??download.totalBytes??0);
    const transferring=download.status==='downloading',speed=transferring&&download.speed;
    const meta=$('.download-transfer-meta',card),text=`${total?` · ${bytes(current)} / ${bytes(total)}`:''}${speed?` · ${bytes(speed)}/s`:''}`;
    if(meta.textContent!==text)meta.textContent=text;
    const progress=$('.download-progress-slot',card);
    if(transferring){
      const percent=Math.max(0,Math.min(100,total?current/total*100:Number(download.progress||0)));
      if(!progress.firstElementChild)progress.innerHTML='<div class="progress-track" role="progressbar" aria-label="Download progress" aria-valuemin="0" aria-valuemax="100"><span></span></div>';
      const track=progress.firstElementChild,rounded=String(Math.round(percent));
      if(track.getAttribute('aria-valuenow')!==rounded)track.setAttribute('aria-valuenow',rounded);
      track.firstElementChild.style.width=`${percent}%`;
    }else if(progress.firstChild)progress.replaceChildren();
  }
  function downloadTimestamp(value){const at=Number(value)>0?timestamp(value):0;return Number.isFinite(at)&&at>0&&at<=8640000000000000?at:0;}
  function renderRetryTimes(){
    for(const label of $$('.download-retry-time')){
      const remaining=Math.max(0,Math.ceil((Number(label.dataset.retryAt)-Date.now())/1000));
      const text=remaining?`Retrying in ${remaining}s`:'Retry is due';if(label.textContent!==text)label.textContent=text;
    }
    for(const label of $$('.download-retry-available')){
      const at=Number(label.dataset.retryAt),text=at>Date.now()?`Retry available after ${dateTimeFormatter.format(at)}`:'Retry available now';
      if(label.textContent!==text)label.textContent=text;
    }
    for(const button of $$('[data-retry-not-before]'))button.disabled=state.clearingDownloadFolder===true||button.classList.contains('busy')||Number(button.dataset.retryNotBefore)>Date.now();
  }
  function downloadUpdateKey(update){return JSON.stringify([update.id,update.updateKey||`file:${update.fileId}`,update.archiveKey||'']);}
  function retainedDownloadUpdate(update){return state.downloads.some(download=>download.id===update.id&&download.status==='completed');}
  function downloadUpdateTarget(update){
    if(update.reviewOnly||Number(update.fileId)<=0)return null;
    return state.downloads.find(download=>modDomain(download)===modDomain(update)&&modId(download)===modId(update)&&fileId(download)===Number(update.fileId))||null;
  }
  function pendingDownloadUpdateTarget(update){return ['queued','authorizing','retrying','downloading','waiting-authorization','awaiting-authorization','waiting','awaiting_authorization'].includes(downloadUpdateTarget(update)?.status);}
  function maybeShowDownloadUpdate(){
    if(downloadUpdateBusy)return;
    if(activeDownloadUpdate){
      const current=state.downloadUpdates.find(update=>downloadUpdateKey(update)===downloadUpdateKey(activeDownloadUpdate)&&retainedDownloadUpdate(update));
      if(current){activeDownloadUpdate=current;renderDownloadUpdate(current);return;}
      activeDownloadUpdate=null;$('#download-update-dialog').close();
    }
    if(state.clearingDownloadFolder||$('dialog[open]'))return;
    const update=state.downloadUpdates.find(update=>retainedDownloadUpdate(update)&&!update.dismissed&&!shownDownloadUpdates.has(downloadUpdateKey(update))&&(!detail||pendingDownloadUpdateTarget(update)||downloadUpdateTarget(update)?.status==='completed'));
    if(update)showDownloadUpdate(update);
  }
  function showDownloadUpdate(update){
    if(downloadUpdateBusy||state.clearingDownloadFolder||$('dialog[open]'))return;
    activeDownloadUpdate=update;shownDownloadUpdates.add(downloadUpdateKey(update));
    renderDownloadUpdate(update);
    $('#download-update-error').classList.add('hidden');
    for(const button of $$('#download-update-dialog button'))button.disabled=false;
    $('#download-update-dialog').showModal();$('#download-update-keep').focus();
  }
  function renderDownloadUpdate(update){
    const completed=downloadUpdateTarget(update)?.status==='completed',pending=pendingDownloadUpdateTarget(update);
    $('#download-update-mod').textContent=update.modName||update.oldName||'A downloaded mod';
    $('#download-update-summary').textContent=update.reviewOnly?`now reports version ${update.version||'not specified'}. Review its available files to choose the right download.`:completed?'has a newer file already downloaded. Choose whether to remove the old archive.':pending?'has a newer file in your download queue. Choose whether to replace the old archive when it finishes.':'has a newer file linked by its author on Nexus.';
    setHtml('#download-update-files',`<div><span>Downloaded version ${esc(update.oldVersion||'not recorded')}</span><strong>${esc(update.oldName||'Downloaded archive')}</strong><code>${esc(update.oldFilename||update.oldPath)}</code></div>${update.reviewOnly?'':`<div><span>Available version ${esc(update.version||'not specified')}</span><strong>${esc(update.name||'Replacement archive')}</strong><code>${esc(update.filename||update.name)}</code></div>`}`);
    $('#download-update-files').classList.toggle('review-only',!!update.reviewOnly);
    $('#download-update-replace').textContent=update.reviewOnly?'Review files':completed?'Replace with downloaded file':pending?'Replace when ready':'Replace';
    $('#download-update-replace-note').textContent=update.reviewOnly?'Nexus has not identified one exact replacement for this archive. Review the file choices and author instructions before downloading.':completed?'Replace uses the newer archive already downloaded, verifies its saved file identity, then permanently deletes this old archive.':pending?'Replace uses the newer file already in your queue, then permanently deletes this old archive only after that download succeeds. Failed or cancelled downloads keep the old archive.':'Replace downloads the newer file first, then permanently deletes this old archive only after the download succeeds. The new archive keeps its own filename.';
    $('#download-update-path').textContent=update.oldPath||'';
  }
  async function actOnDownloadUpdate(action){
    if(!activeDownloadUpdate||downloadUpdateBusy)return;
    const update=activeDownloadUpdate;downloadUpdateBusy=true;
    for(const button of $$('#download-update-dialog button'))button.disabled=true;
    $('#download-update-error').classList.add('hidden');
    const reviewFiles=action==='replaceDownloadUpdate'&&update.reviewOnly,pending=pendingDownloadUpdateTarget(update);
    try{
      const result=await rpc(reviewFiles?'dismissDownloadUpdate':action,{id:update.id,fileId:Number(update.fileId),updateKey:update.updateKey||`file:${update.fileId}`,archiveKey:update.archiveKey});
      consume(result);
      activeDownloadUpdate=null;$('#download-update-dialog').close();
      if(reviewFiles)await showMod(modKey(update));
      else if(action==='replaceDownloadUpdate'){
        if(downloadUpdateTarget(update)?.status==='completed'){if(!result?.notice&&!result?.state?.notice)toast(retainedDownloadUpdate(update)?'The downloaded update is ready. The old archive was kept.':'The downloaded update replaced the old archive.');}
        else toast(`${pending?'Replacement scheduled.':'Replacement queued.'} The old archive stays until the new download finishes.`);
      }
      else if(action==='deleteDownloadUpdate')toast('Old archive deleted. Your download history is kept.');
    }catch(error){
      if(action==='dismissDownloadUpdate'){activeDownloadUpdate=null;$('#download-update-dialog').close();toast(error.message,true);}
      else{$('#download-update-error').textContent=error.message;$('#download-update-error').classList.remove('hidden');}
    }
    finally{downloadUpdateBusy=false;for(const button of $$('#download-update-dialog button'))button.disabled=false;maybeShowDownloadUpdate();}
  }
  async function checkDownloadedUpdates(){
    if(checkingDownloadUpdates||refreshPromise||state.refreshProgress?.running||state.clearingDownloadFolder||!state.settings.hasApiKey||!state.downloads.some(download=>download.status==='completed'))return;
    checkingDownloadUpdates=true;
    try{consume(await rpc('checkDownloadUpdates'));}catch{/* Retry at the next check; saved updates remain available. */}
    finally{checkingDownloadUpdates=false;}
  }
  function renderDownloadControls(){
    const clearing=state.clearingDownloadFolder===true;
    const active=state.downloads.some(d=>['queued','authorizing','retrying','downloading','waiting-authorization','awaiting-authorization','waiting','awaiting_authorization'].includes(d.status||'queued'));
    const clear=$('#clear-download-folder-button');
    clear.disabled=clearing||active||clear.classList.contains('busy');clear.setAttribute('aria-busy',String(clearing||clear.classList.contains('busy')));
    $('#download-folder').disabled=clearing;
    const selectedButton=$('#download-selected');
    if(selectedButton){selectedButton.classList.toggle('busy',fileBatch!==null);selectedButton.setAttribute('aria-busy',String(fileBatch!==null));}
    for(const button of $$('[data-download-file],[data-retry-download],#download-selected,#browse-folder-button,#save-folder-button'))button.disabled=clearing||button.classList.contains('busy')||Number(button.dataset.retryNotBefore)>Date.now()||(fileBatch!==null&&button.hasAttribute('data-download-file'))||(button.id==='download-selected'&&selectedFiles.size===0);
    $('#save-queue-settings').disabled=clearing||queueSettingsSaving;
    $('#save-queue-settings').classList.toggle('busy',queueSettingsSaving);
    $('#download-queue-form').setAttribute('aria-busy',String(queueSettingsSaving));
    renderBatchControls();
  }
  function renderSettings(){
    const connected=!!(state.user || state.settings.hasApiKey);
    $('#connection-badge').textContent=state.user?'Connected':state.settings.hasApiKey?'Key saved':'Not connected';$('#connection-badge').classList.toggle('current',!!state.user);
    $('#api-key').placeholder=connected?'A key is saved. Paste here to replace it.':'Paste a personal Nexus API key';
    $('#download-folder').value=downloadFolderDraft??state.settings.downloadFolder??'';
    for(const [key,[id,fallback]] of Object.entries(queueSettingFields)){
      const input=$(`#${id}`),value=queueSettingsDraft?.[key]??state.settings[key]??fallback;
      if(input.type==='checkbox')input.checked=value===true;else input.value=String(value);
    }
    if($('#cache-size'))$('#cache-size').textContent=state.settings.cacheSizeMB!=null?`${Number(state.settings.cacheSizeMB).toFixed(1)} MB cached. Images can be fetched again.`:'Images can be fetched again when you open the app.';
    renderDownloadControls();
  }
  async function saveQueueSettings(event){
    event.preventDefault();
    const form=$('#download-queue-form');if(queueSettingsSaving||!form.reportValidity())return;
    const payload={};
    for(const [key,[id]] of Object.entries(queueSettingFields)){const input=$(`#${id}`);payload[key]=input.type==='checkbox'?input.checked:Number(input.value);}
    const revision=queueSettingsRevision,result=$('#queue-settings-result');
    queueSettingsSaving=true;result.textContent='';result.setAttribute('role','status');renderDownloadControls();
    try{
      consume(await rpc('saveSettings',payload));
      if(queueSettingsRevision===revision){queueSettingsDraft=null;renderSettings();}
      result.textContent='Queue settings saved.';
    }catch(error){result.textContent=error.message;result.setAttribute('role','alert');}
    finally{queueSettingsSaving=false;renderDownloadControls();}
  }

  // Nexus descriptions can mix HTML and BBCode. Parse both, then rebuild only
  // readable markup; author-supplied attributes never go straight into the UI.
  function youtubeVideoId(value){
    const valid=id=>/^[A-Za-z0-9_-]{11}$/.test(id||'')?id:'';
    const text=String(value).trim();if(valid(text))return text;
    try{
      const url=new URL(text);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)return '';
      const host=url.hostname.toLowerCase();
      if(['youtu.be','www.youtu.be'].includes(host))return valid(url.pathname.slice(1));
      if(!['youtube.com','www.youtube.com','m.youtube.com'].includes(host))return '';
      if(url.pathname==='/watch')return valid(url.searchParams.get('v'));
      const path=url.pathname.match(/^\/(?:embed|shorts|live)\/([A-Za-z0-9_-]{11})\/?$/);return path?path[1]:'';
    }catch{return '';}
  }
  // Changelogs and notes are often written in Markdown. Translate the common
  // syntax into the BBCode below so every format shares one sanitizer.
  const bbcodeTags='b|i|u|s|strike|url|img|youtube|quote|list|size|color|font|center|left|right|spoiler|h[1-6]|hr|\\*';
  function markdownToBBCode(source){
    const held=[];
    const hold=value=>`${held.push(value)-1}`;
    const restore=value=>{let previous;do{previous=value;value=value.replace(/(\d+)/g,(_,index)=>held[index]);}while(value!==previous);return value;};
    const wrap=(tag,body,arg='')=>`${hold(`[${tag}${arg}]`)}${body}${hold(`[/${tag}]`)}`;
    const bbcode=new RegExp(`\\[(url|img|youtube)\\][^\\n]*?\\[\\/\\1\\]|\\[\\/?(?:${bbcodeTags})(?:=[^\\]\\n]*)?\\]`,'gi');
    const bareUrl=url=>{
      // Leave sentence punctuation and an unmatched closing parenthesis outside the link.
      let end=url.length;while(end&&(/[.,;:!?'"]/.test(url[end-1])||(url[end-1]===')'&&(url.slice(0,end).match(/\(/g)||[]).length<(url.slice(0,end).match(/\)/g)||[]).length)))end--;
      return wrap('url',hold(url.slice(0,end)))+url.slice(end);
    };
    const inline=line=>line
      .replace(/(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g,(_,fence,code)=>hold(`[icode]${code.replace(/^ ([^\n]*[^ ]) $/,'$1')}[/icode]`))
      .replace(/\\([\\`*_~#>+\-.!|()[\]])/g,(_,character)=>hold(character))
      .replace(/(!?)\[([^\]\n]+)\]\(\s*<?(https?:\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/gi,(_,image,label,url)=>image?hold(`[img]${url}[/img]`):wrap('url',label,`=${url}`))
      .replace(bbcode,hold)
      .replace(/<(https?:\/\/[^\s<>]+)>|https?:\/\/[^\s<>[\]"]+/gi,(url,bracketed)=>bracketed?wrap('url',hold(bracketed)):bareUrl(url))
      .replace(/~~(?=\S)([^\n]*?\S)~~/g,(_,body)=>wrap('s',body))
      .replace(/(^|[^\w*])\*\*\*(?=[^\s*])([^\n]*?[^\s*])\*\*\*(?![\w*])/g,(_,before,body)=>before+wrap('b',wrap('i',body)))
      .replace(/(^|[^\w*])\*\*(?=[^\s*])([^\n]*?[^\s*])\*\*(?![\w*])/g,(_,before,body)=>before+wrap('b',body))
      .replace(/(^|[^\w])__(?=[^\s_])([^\n]*?[^\s_])__(?!\w)/g,(_,before,body)=>before+wrap('b',body))
      .replace(/(^|[^\w*])\*(?=[^\s*])([^\n]*?[^\s*])\*(?![\w*])/g,(_,before,body)=>before+wrap('i',body))
      .replace(/(^|[^\w])_(?=[^\s_])([^\n]*?[^\s_])_(?!\w)/g,(_,before,body)=>before+wrap('i',body));
    const listItem=/^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
    function list(items){
      const levels=[];let output='';
      for(const item of items){
        while(levels.length&&item.indent<levels[levels.length-1])output+='[/list]',levels.pop();
        if(!levels.length||item.indent>levels[levels.length-1])levels.push(item.indent),output+=item.ordered?'[list=1]':'[list]';
        output+=`[*]${inline(item.text)}`;
      }
      return output+'[/list]'.repeat(levels.length);
    }
    function blocks(text){
      const lines=text.split('\n'),parts=[];
      for(let i=0;i<lines.length;i++){
        const line=lines[i];let match;
        if((match=line.match(/^ {0,3}(`{3,}|~{3,})/))){
          const close=new RegExp(`^ {0,3}${match[1][0]}{${match[1].length},}[ \\t]*$`),body=[];
          while(++i<lines.length&&!close.test(lines[i]))body.push(lines[i]);
          parts.push({block:true,text:hold(`[code]${body.join('\n')}[/code]`)});continue;
        }
        if((match=line.match(/^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/))){parts.push({block:true,text:`[h${match[1].length}]${inline(match[2])}[/h${match[1].length}]`});continue;}
        if(/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)){parts.push({block:true,text:'[hr]'});continue;}
        if(/^ {0,3}>/.test(line)){
          const quoted=[];for(;i<lines.length&&/^ {0,3}>/.test(lines[i]);i++)quoted.push(lines[i].replace(/^ {0,3}> ?/,''));
          i--;parts.push({block:true,text:`[quote]${blocks(quoted.join('\n'))}[/quote]`});continue;
        }
        if(listItem.test(line)){
          const items=[];
          for(;i<lines.length;i++){
            const item=lines[i].match(listItem);
            if(item){items.push({indent:item[1].replace(/\t/g,'    ').length,ordered:/\d/.test(item[2]),text:item[3]});continue;}
            if(/^[ \t]+\S/.test(lines[i])){items[items.length-1].text+='\n'+lines[i].trim();continue;}
            break;
          }
          i--;parts.push({block:true,text:list(items)});continue;
        }
        parts.push({block:false,text:inline(line)});
      }
      // Block elements bring their own spacing, so blank lines beside them would
      // only add empty rows. Authored line breaks between text are kept.
      const blank=part=>!part.block&&!part.text.trim();
      const neighbour=(index,step)=>{for(index+=step;index>=0&&index<parts.length;index+=step)if(!blank(parts[index]))return parts[index];return null;};
      const kept=parts.filter((part,index)=>{if(!blank(part))return true;const before=neighbour(index,-1),after=neighbour(index,1);return before&&after&&!before.block&&!after.block;});
      return kept.map((part,index)=>(index&&!part.block&&!kept[index-1].block?'\n':'')+part.text).join('');
    }
    const text=String(source).replace(/[]/g,'').replace(/\[code(?:=[^\]\n]*)?\][\s\S]*?\[\/code\]/gi,hold);
    return restore(blocks(text));
  }
  function richText(source){
    if(!source)return '';
    let text=String(source).replace(/\r\n?/g,'\n');
    const htmlLike=/<\/?(?:p|div|br|ul|ol|li|strong|b|em|i|u|s|img|a|span|h[1-6]|table|blockquote|pre|code|script|iframe)\b/i.test(text);
    if(!htmlLike){
      // Plain notes from Nexus carry character references such as &#92; for a
      // backslash. Decode them once here; the text is escaped again below.
      const decoded=document.createElement('textarea');decoded.innerHTML=text.replace(/</g,'&lt;');
      text=markdownToBBCode(decoded.value);
    }
    const root={tag:'',children:[]},stack=[root];
    // HTML tokens are opaque here, so BBCode-looking attribute values and code
    // examples are left intact for the sanitizer below.
    const tokens=new RegExp(`<pre\\b[^>]*>[\\s\\S]*?<\\/pre\\s*>|<code\\b[^>]*>[\\s\\S]*?<\\/code\\s*>|<!--[\\s\\S]*?-->|<(?:[^<>"']|"[^"]*"|'[^']*')+>|\\[code(?:=[^\\]\\n]*)?\\]([\\s\\S]*?)\\[\\/code\\]|\\[(\\/)?(${bbcodeTags})(?:=([^\\]\\n]*))?\\]|\\[icode\\]([^\\n]*?)\\[\\/icode\\]`,'gi');
    const append=value=>stack[stack.length-1].children.push(value);
    const unquote=value=>{
      const decoded=document.createElement('textarea');decoded.innerHTML=String(value??'').replace(/</g,'&lt;');
      return decoded.value.trim().replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/,(_,double,single)=>double??single);
    };
    const sizes=['0.9em','1em','1.1em','1.25em','1.5em','1.75em','2em'];
    const safeColor=value=>/^(?:#[0-9a-f]{3,8}|[a-z]{1,24}|rgba?\([\d.,%\s]{1,60}\))$/i.test(value)&&CSS.supports('color',value)?value:'';
    const raw=value=>htmlLike?value:esc(value);
    let cursor=0,match;
    while((match=tokens.exec(text))){
      append(raw(text.slice(cursor,match.index)));cursor=tokens.lastIndex;
      if(match[0][0]==='<'){append({tag:'html',html:raw(match[0])});continue;}
      if(match[1]!==undefined){append({tag:'code',children:[esc(match[1])]});continue;}
      if(match[5]!==undefined){append({tag:'icode',children:[esc(match[5])]});continue;}
      const closing=!!match[2],tag=match[3].toLowerCase();
      if(tag==='hr'){if(!closing)append({tag,children:[]});continue;}
      if(tag==='*'){
        const list=stack.map(node=>node.tag).lastIndexOf('list');
        if(list<0){append('• ');continue;}
        stack.length=list+1;const item={tag:'li',children:[]};append(item);stack.push(item);continue;
      }
      if(closing){
        const index=stack.map(node=>node.tag).lastIndexOf(tag);
        if(index>0)stack.length=index;
        continue;
      }
      const node={tag,arg:unquote(match[4]),children:[]};append(node);stack.push(node);
    }
    append(raw(text.slice(cursor)));
    function render(node,inCode=false){
      if(typeof node==='string')return inCode?node:node.replace(/\n/g,'<br>');
      if(node.tag==='html')return node.html;
      const body=node.children.map((child,index)=>{
        // Ignore HTML indentation beside block elements while retaining authored
        // line breaks in plain text and mixed inline formatting.
        if(typeof child==='string'&&/^\s*\n\s*$/.test(child)&&[node.children[index-1],node.children[index+1]].some(sibling=>sibling?.tag==='html'&&/^<\/?(?:p|div|ul|ol|li|h[1-6]|table|tr|td|th|blockquote|pre)\b/i.test(sibling.html)))return '';
        return render(child,inCode||node.tag==='code'||node.tag==='icode');
      }).join('');
      const tags={b:'strong',i:'em',u:'u',s:'s',strike:'s',quote:'blockquote',li:'li',icode:'code',h1:'h1',h2:'h2',h3:'h3',h4:'h4',h5:'h5',h6:'h6'};
      if(node.tag==='hr')return '<hr>';
      if(tags[node.tag])return `<${tags[node.tag]}>${body}</${tags[node.tag]}>`;
      if(node.tag==='code')return `<pre><code>${body}</code></pre>`;
      if(node.tag==='list')return `<${node.arg?'ol':'ul'}>${body}</${node.arg?'ol':'ul'}>`;
      if(node.tag==='spoiler')return `<details><summary>${esc(node.arg||'Show spoiler')}</summary>${body}</details>`;
      if(node.tag==='youtube'){
        const id=youtubeVideoId(node.arg||new DOMParser().parseFromString(body,'text/html').body.textContent);
        return id?`<a class="youtube-video" href="https://www.youtube.com/watch?v=${id}"><img src="https://i.ytimg.com/vi/${id}/hqdefault.jpg" alt=""><span>▶ Watch on YouTube</span></a>`:body;
      }
      if(node.tag==='url'||node.tag==='img'){
        const value=node.arg||new DOMParser().parseFromString(node.children.filter(child=>typeof child==='string').join(''),'text/html').body.textContent.trim();
        return node.tag==='url'?`<a href="${esc(value)}">${body}</a>`:`<img src="${esc(value)}" alt="Mod image">`;
      }
      if(node.tag==='size'){
        const size=sizes[Number(node.arg)-1];return size?`<span style="font-size:${size}">${body}</span>`:body;
      }
      if(node.tag==='color'){const color=safeColor(node.arg);return color?`<span style="color:${color}">${body}</span>`:body;}
      if(['left','center','right'].includes(node.tag))return `<div style="text-align:${node.tag}">${body}</div>`;
      return body;
    }
    const parsed=new DOMParser().parseFromString(render(root),'text/html');
    const allowed=new Set(['P','BR','STRONG','B','EM','I','U','S','UL','OL','LI','H1','H2','H3','H4','H5','H6','DIV','SPAN','IMG','A','HR','TABLE','THEAD','TBODY','TR','TD','TH','BLOCKQUOTE','CODE','PRE','DETAILS','SUMMARY']);
    const blocked=new Set(['SCRIPT','STYLE','IFRAME','OBJECT','EMBED','FORM','INPUT','BUTTON','TEXTAREA','SELECT','SVG','MATH','LINK','META','BASE']);
    function clean(node){
      if(node.nodeType===Node.TEXT_NODE)return document.createTextNode(node.textContent);
      if(node.nodeType!==Node.ELEMENT_NODE)return document.createTextNode('');
      if(blocked.has(node.tagName))return document.createTextNode('');
      const out=allowed.has(node.tagName)?document.createElement(node.tagName.toLowerCase()):document.createDocumentFragment();
      if(['SPAN','DIV','P'].includes(node.tagName)){
        const color=safeColor(node.style.color),size=node.style.fontSize,align=node.style.textAlign;
        if(color)out.style.color=color;
        if(sizes.includes(size))out.style.fontSize=size;
        if(['left','center','right'].includes(align))out.style.textAlign=align;
      }
      if(node.tagName==='A'){
        const url=imageUrl(node.getAttribute('href'));if(url){
          out.setAttribute('href',url);out.setAttribute('data-external','true');
          if(node.classList.contains('youtube-video')&&/^https:\/\/www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]{11}$/.test(url)){
            out.className='youtube-video';out.setAttribute('aria-label',`Watch YouTube video ${youtubeVideoId(url)} in your browser`);
          }
        }
      }
      if(node.tagName==='IMG'){const url=imageUrl(node.getAttribute('src'));if(!url)return document.createTextNode('');out.setAttribute('src',url);out.setAttribute('alt',node.getAttribute('alt')??'Mod image');out.setAttribute('loading','lazy');out.setAttribute('referrerpolicy','no-referrer');}
      if(['TD','TH'].includes(node.tagName)){
        for(const attribute of ['colspan','rowspan']){const span=Number(node.getAttribute(attribute));if(Number.isInteger(span)&&span>=1&&span<=100)out.setAttribute(attribute,String(span));}
        const scope=node.getAttribute('scope');if(node.tagName==='TH'&&['row','col','rowgroup','colgroup'].includes(scope))out.setAttribute('scope',scope);
      }
      for(const child of node.childNodes)out.append(clean(child));
      return out;
    }
    const target=document.createElement('div');for(const child of parsed.body.childNodes)target.append(clean(child));
    // Keep table relationships available after visual rows wrap. Labels come
    // from this table's headers only, and enter the DOM as plain text.
    for(const table of target.querySelectorAll('table')){
      table.setAttribute('role','table');
      for(const group of table.querySelectorAll('thead,tbody,tfoot'))if(group.closest('table')===table)group.setAttribute('role','rowgroup');
      const rows=[...table.querySelectorAll('tr')].filter(row=>row.closest('table')===table);
      const headerRow=rows.find(row=>[...row.cells].some(cell=>cell.tagName==='TH'&&!['row','rowgroup'].includes(cell.getAttribute('scope'))));
      const headerIndex=rows.indexOf(headerRow),labels=[],occupied=[];
      rows.forEach((row,rowIndex)=>{
        row.setAttribute('role','row');let column=0;
        for(const cell of row.cells){
          const colspan=cell.colSpan,rowspan=cell.rowSpan;
          while(Array.from({length:colspan},(_,offset)=>occupied[column+offset]>rowIndex).some(Boolean))column++;
          const scope=cell.getAttribute('scope'),inHead=cell.closest('thead')?.closest('table')===table;
          const rowHeader=['row','rowgroup'].includes(scope)||(!['col','colgroup'].includes(scope)&&row!==headerRow&&!inHead);
          cell.setAttribute('role',cell.tagName==='TH'?(rowHeader?'rowheader':'columnheader'):'cell');
          cell.setAttribute('aria-colindex',String(column+1));
          if(colspan>1)cell.setAttribute('aria-colspan',String(colspan));
          if(rowspan>1)cell.setAttribute('aria-rowspan',String(rowspan));
          if(row===headerRow&&cell.tagName==='TH'&&!rowHeader){
            const label=cell.cloneNode(true);for(const nested of label.querySelectorAll('table'))nested.remove();
            const text=label.textContent.trim().replace(/\s+/g,' ');
            for(let offset=0;offset<colspan;offset++)labels[column+offset]=text;
          }else if(cell.tagName==='TD'&&headerIndex<rowIndex){
            const label=[...new Set(labels.slice(column,column+colspan).filter(Boolean))].join(' / ');
            if(label)cell.setAttribute('data-column-label',label);
          }
          for(let offset=0;offset<colspan;offset++)occupied[column+offset]=rowIndex+rowspan;
          column+=colspan;
        }
      });
    }
    return target.innerHTML;
  }

  async function showMod(key,download=null){
    const libraryMod=state.mods.find(m=>modKey(m)===key),mod=libraryMod||(download&&downloadMod(download));if(!mod)return;
    if(!detail)lastFocus=document.activeElement;
    detail={mod,download,inLibrary:!!libraryMod,files:[],changelogs:{},requirements:[]};detailTab='files';selectedFiles.clear();filePreviews.clear();
    renderFloatingDownload();
    for(const background of $$('.sidebar,main'))background.inert=true;
    $('#detail-panel').classList.remove('hidden');$('#detail-scrim').classList.remove('hidden');document.body.style.overflow='hidden';$('#detail-close').focus();
    $('#detail-breadcrumb').textContent=gameName(modDomain(mod)).toUpperCase();
    const loading='<div class="loading" role="status"><span class="spinner"></span>Getting mod details…</div>';
    $('#detail-content').innerHTML=download?`<div class="detail-tab-content">${renderDownloadedFile(null,false)}${loading}</div>`:loading;
    $('#detail-content').scrollTop=0;
    const token=++detailToken;
    try{
      const result=await rpc('getModDetails',{gameDomain:modDomain(mod),modId:modId(mod)});
      if(token!==detailToken)return;
      detail={...detail,...result,mod:{...mod,...result?.mod},files:result?.files??[]};
      renderDetail();
    }catch(error){
      if(token!==detailToken)return;
      $('#detail-content').innerHTML=`<div class="detail-tab-content">${download?renderDownloadedFile(null,false):''}<h3>Couldn’t load this mod</h3><p class="subtle-empty">${esc(error.message)}</p><div class="detail-error-actions"><button class="button" data-detail-retry="${esc(key)}">Try again</button><button class="button" data-open-mod="true">Open on Nexus ${icon('arrow')}</button></div></div>`;
    }
    if(download&&document.activeElement===$('#detail-close')){
      const summary=$('.downloaded-file');
      summary?.focus({preventScroll:true});summary?.scrollIntoView({block:'nearest'});
    }
  }
  function closeDetail(){detailToken++;filePreviews.clear();$('#detail-panel').classList.add('hidden');$('#detail-scrim').classList.add('hidden');document.body.style.overflow='';detail=null;for(const background of $$('.sidebar,main'))background.inert=false;if(lastFocus?.isConnected)lastFocus.focus();renderFloatingDownload();maybeShowDownloadUpdate();}
  function renderDetail(){
    if(!detail)return;const mod=detail.mod,img=imageUrl(picture(mod));
    detail.changelogEntries=prepareChangelogs(detail.changelogs);
    // File notes often carry the clean-install instruction instead of the changelog.
    detail.fileInstructions=new Map();
    for(const file of detail.files){
      if(categoryName(file)==='Old versions')continue;
      const instruction=installationInstruction(changelogText(file.description));
      if(instruction)detail.fileInstructions.set(fileId(file),instruction);
    }
    if(detail.download){
      const id=Number(detail.download.fileId??detail.download.file_id);
      detail.downloadedFile=id>0?detail.files.find(file=>fileId(file)===id):null;
      const version=releaseVersion(detail.download.version||detail.downloadedFile?.version);
      detail.downloadedRelease=version?detail.changelogEntries.find(entry=>releaseVersion(entry.version)===version):null;
    }
    const reviewButton=detail.inLibrary?`<button class="text-button detail-review-button" id="mark-reviewed-button" title="Dismiss the current update without changing your download date">${icon('check')}Mark reviewed</button>`:'';
    $('#detail-content').innerHTML=`<div class="detail-hero">${img?`<img src="${esc(img)}" alt="">`:`<div class="hero-fallback">${icon('game')}</div>`}</div><div class="detail-intro"><div class="detail-game">${esc(gameName(modDomain(mod)))}</div><h2>${esc(mod.name)}</h2><div class="detail-byline">${mod.author?`<span>By ${esc(mod.author)}</span>`:''}<span>Version ${esc(mod.version||'—')}</span><span>Updated ${esc(date(updated(mod)))}</span>${renderInstallationTag()}${reviewButton}</div></div><div class="detail-tabs" role="tablist" aria-label="Mod content">${['files','overview','changelog','requirements'].map(tab=>`<button id="detail-tab-${tab}" data-detail-tab="${tab}" class="${detailTab===tab?'active':''}" role="tab" aria-selected="${detailTab===tab}" aria-controls="detail-tab-body" tabindex="${detailTab===tab?0:-1}">${{files:'Files',overview:'Overview',changelog:'Changelog',requirements:'Requirements'}[tab]}${tab==='files'?` (${detail.files.length})`:''}</button>`).join('')}</div><div class="detail-tab-content" id="detail-tab-body" role="tabpanel" tabindex="0" aria-labelledby="detail-tab-${detailTab}"></div>`;
    renderDetailTab();
  }
  function activateDetailTab(tab,focus=false){
    const target=$(`[data-detail-tab="${tab}"]`);if(!detail||!target)return;
    detailTab=tab;
    for(const button of $$('[data-detail-tab]')){
      const active=button===target;button.classList.toggle('active',active);button.setAttribute('aria-selected',String(active));button.tabIndex=active?0:-1;
    }
    $('#detail-tab-body').setAttribute('aria-labelledby',target.id);renderDetailTab();if(focus)target.focus();
  }
  function categoryName(file){const category=file.category??file.categoryName??file.category_name??file.category_id??'Other files';const map={1:'Main files',2:'Updates',3:'Optional files',4:'Old versions',5:'Miscellaneous',6:'Old versions',MAIN:'Main files',OPTIONAL:'Optional files',UPDATE:'Updates',OLD_VERSION:'Old versions',MISCELLANEOUS:'Miscellaneous',ARCHIVED:'Old versions'};return map[category] || (/^main/i.test(category)?'Main files':/^optional/i.test(category)?'Optional files':String(category));}
  const releaseVersion=value=>String(value??'').trim().replace(/^v(?=\d)/i,'').toLowerCase();
  function renderDownloadedFile(file,loaded=true){
    const download=detail.download,version=download.version||file?.version,dateAt=downloadTimestamp(download.downloadedAt);
    const filename=download.filename||download.fileName||download.name||'Saved archive';
    const fileNotes=file?richText(file.changelog):'';
    const unavailable=Number(download.fileId??download.file_id)>0?'This file is missing from the current Nexus file list.':'This download record does not include a Nexus file ID.';
    return `<section class="downloaded-file" tabindex="-1" aria-labelledby="downloaded-file-heading"><div class="downloaded-file-header"><div><h3 id="downloaded-file-heading">${icon('check')}Downloaded file</h3><strong>${esc(filename)}</strong><div class="downloaded-file-meta"><span>${version?`Version ${esc(version)}`:'Version not recorded'}</span>${dateAt?`<span>Downloaded ${esc(date(dateAt,true))}</span>`:''}</div></div>${detail.downloadedRelease?'<button class="button small" data-downloaded-changelog>Version changelog</button>':''}</div>${loaded&&!file?`<p class="downloaded-file-note">${unavailable}</p>`:''}${fileNotes?`<details class="downloaded-file-notes"><summary>File release notes</summary><div class="rich-text">${fileNotes}</div></details>`:''}${file?renderFileCard(file):''}</section>`;
  }
  function fileDownloadedAt(file){
    if(!detail)return 0;
    const domain=modDomain(detail.mod),mod=modId(detail.mod),id=fileId(file),key=`${domain}:${mod}:${id}`;
    let at=timestamp(file.downloadedAt);
    const saved=state.fileDownloads?.[key];
    if(saved?.status==='completed')at=Math.max(at,timestamp(saved.downloadedAt));
    for(const record of state.downloads)if(record.status==='completed'&&modDomain(record)===domain&&modId(record)===mod&&fileId(record)===id)at=Math.max(at,timestamp(record.downloadedAt));
    return at;
  }
  function fileDownloadFlag(at){return `${at?icon('check'):''}${at?'Downloaded':'No download recorded'}`;}
  function refreshFileDownloadFlags(){
    if(!detail||detailTab!=='files')return;
    for(const file of detail.files){
      const card=$(`[data-file-card="${fileId(file)}"]`,$('#detail-panel'));if(!card)continue;
      const at=fileDownloadedAt(file),flag=$('.file-download-flag',card),when=$('.file-downloaded-date',card);
      if(!flag||!when||card.dataset.downloadedAt===String(at))continue;
      card.dataset.downloadedAt=String(at);flag.classList.toggle('downloaded',!!at);flag.innerHTML=fileDownloadFlag(at);
      flag.title=at?'This exact file has a recorded download. Installation is manual.':'No download date is available for this exact file.';
      when.textContent=at?`Last downloaded ${date(at,true)}`:'';when.classList.toggle('hidden',!at);
    }
  }
  function previewTree(entries){
    const root=new Map();
    for(const entry of entries){
      const parts=String(entry.path||'').replace(/\\/g,'/').split('/').filter(Boolean);if(!parts.length)continue;
      if(parts.length>64)parts.splice(63,parts.length-63,parts.slice(63).join('/'));
      let siblings=root;
      parts.forEach((name,index)=>{if(!siblings.has(name))siblings.set(name,{name,children:new Map()});const node=siblings.get(name);if(index===parts.length-1)node.entry=entry;siblings=node.children;});
    }
    const render=(nodes,depth=0)=>`<ul>${[...nodes.values()].sort((a,b)=>Number(!!b.children.size||!!b.entry?.isDirectory)-Number(!!a.children.size||!!a.entry?.isDirectory)||a.name.localeCompare(b.name,undefined,{numeric:true,sensitivity:'base'})).map(node=>{
      const folder=node.children.size>0||node.entry?.isDirectory;
      return folder?`<li><details class="preview-folder" ${depth===0?'open':''}><summary>${icon('folder')}<span>${esc(node.name)}</span></summary>${node.children.size?render(node.children,depth+1):'<p class="preview-empty-folder">Empty folder</p>'}</details></li>`:`<li class="preview-file"><span class="preview-file-name">${esc(node.name)}</span><small>${esc(node.entry?.sizeLabel||bytes(node.entry?.size))}</small></li>`;
    }).join('')}</ul>`;
    return render(root);
  }
  function renderFilePreview(id){
    const card=$(`[data-file-card="${id}"]`,$('#detail-panel'));if(!card)return;
    const preview=filePreviews.get(id),button=$('[data-preview-file]',card),panel=$('.file-preview',card);
    button.setAttribute('aria-expanded',String(preview?.open===true));panel.classList.toggle('hidden',preview?.open!==true);
    if(!preview)return;
    panel.setAttribute('aria-busy',String(preview.loading===true));
    if(preview.loading){panel.innerHTML='<p class="preview-message" role="status">Loading file contents...</p>';return;}
    if(preview.error){panel.innerHTML=`<p class="preview-message" role="alert">${esc(preview.error)}</p><button class="button small" data-retry-preview="${id}">Retry preview</button>`;return;}
    const result=preview.result||{},entries=Array.isArray(result.entries)?result.entries:[];
    panel.innerHTML=`<h4>File contents</h4>${result.notice?`<p class="preview-message">${esc(result.notice)}</p>`:''}${entries.length?`<div class="file-preview-tree">${previewTree(entries)}</div>`:`<p class="preview-message">${result.available===false?'Nexus has no file contents preview for this archive.':'No files are listed in this archive.'}</p>`}${result.truncated?'<p class="preview-message">This preview shows only part of the archive listing.</p>':''}`;
  }
  async function previewFile(id,retry=false){
    id=Number(id);if(!detail||!detail.files.some(file=>fileId(file)===id))return;
    const previous=filePreviews.get(id);
    if(previous&&!retry){previous.open=!previous.open;renderFilePreview(id);return;}
    const preview={open:true,loading:true};filePreviews.set(id,preview);renderFilePreview(id);
    const token=detailToken,mod=detail.mod;
    try{const result=await rpc('getFileContents',{gameDomain:modDomain(mod),modId:modId(mod),fileId:id});if(token!==detailToken||filePreviews.get(id)!==preview)return;preview.result=result;}
    catch(error){if(token!==detailToken||filePreviews.get(id)!==preview)return;preview.error=error.message;}
    finally{if(token===detailToken&&filePreviews.get(id)===preview){preview.loading=false;renderFilePreview(id);}}
  }
  const versionCollator=new Intl.Collator(undefined,{numeric:true,sensitivity:'base'});
  function compareChangelogVersions(a,b){
    const parse=value=>String(value).trim().replace(/^v(?=\d)/i,'').split('+')[0].match(/^(\d+(?:\.\d+)*)(.*)$/);
    const first=parse(a),second=parse(b);
    if(first&&second){
      const left=first[1].split('.').map(Number),right=second[1].split('.').map(Number);
      for(let i=0;i<Math.max(left.length,right.length);i++){const difference=(right[i]||0)-(left[i]||0);if(difference)return difference;}
      const leftSuffix=first[2].replace(/^[\s._-]+/,''),rightSuffix=second[2].replace(/^[\s._-]+/,'');
      // The release precedes its previews; numeric suffixes put rc.10 before rc.2.
      if(!leftSuffix||!rightSuffix)return leftSuffix?1:rightSuffix?-1:0;
      return versionCollator.compare(rightSuffix,leftSuffix);
    }
    return versionCollator.compare(String(b),String(a));
  }
  function changelogText(source){
    const template=document.createElement('template');template.innerHTML=richText(source);
    // Keep inline word fragments together, but separate paragraphs and line breaks.
    for(const node of template.content.querySelectorAll('br,p,div,li,h1,h2,h3,h4,h5,h6,tr,td,th,blockquote,pre,summary')){
      const separator=node.tagName==='BR'?' ':'\n';node.before(document.createTextNode(separator));node.after(document.createTextNode(separator));
    }
    return template.content.textContent.replace(/[^\S\n]+/g,' ').trim();
  }
  function installationInstruction(text){
    const normalized=text.replace(/[\u2010-\u2015\u2212]/g,'-');
    const reinstall=/\b(?:re[\s-]?install(?:ation|ing|ed|s)?|un[\s-]?install(?:ation|ing|ed|s)?|(?:clean|fresh)[\s-]+install(?:ation)?)\b/;
    const removeOld=/\b(?:remov(?:e|ing)|delet(?:e|ing))\b[^!?;\n]{0,100}?\b(?:old|older|previous|prior|existing|outdated)\b[^!?;\n]{0,60}?(?:\b(?:versions?|installations?|files?|folders?|mods?|archives?)\b|\.[a-z][a-z0-9]{1,8}\b)/;
    // Authors often name what to remove ("npcactionsfixes", Foo.reds) instead of
    // calling it a file or folder: removal before updating, or from a game path, warns.
    const removeNamed=/\b(?:remove|delete)\b[^!?;\n]{0,80}?(?:\bbefore\b[^!?;\n]{0,30}?\b(?:updat(?:e|ing)|upgrad(?:e|ing)|install(?:ing|ation)?)\b|\bfrom\s+(?!https?:)[^\s!?;]*[\\/])/;
    const actions=new RegExp([reinstall.source,removeOld.source,removeNamed.source].join('|'),'gi');
    const negatedBefore=/\b(?:no(?:\s+need\s+(?:to|for))?|(?:do(?:es)?\s+not|don['’]t|doesn['’]t)(?:\s+(?:need|have)\s+to)?|need\s+not|never|without|(?:not|no\s+longer)\s+(?:necessary|required|needed)\s+to|instead\s+of|rather\s+than)(?:\s+(?:a|an|the|full|fully|complete|completely|manually|always|necessarily|do|perform))*\s*$/i;
    const negatedAfter=/^(?:\s+(?:the|this|your|old|previous|existing|mod|version|files|first|it)){0,5}\s*(?:(?:is|are|was|were|will\s+be)\s+)?(?:not\s+(?:required|necessary|needed|recommended)|no\s+longer\s+(?:required|necessary|needed)|unnecessary|(?:isn['’]t|aren['’]t)\s+(?:required|necessary|needed))/i;
    // Negation applies to its own clause; a later instruction can still warn.
    for(const clause of normalized.split(/(?<=[.!?])(?=\s|$)|(?<=[;,])|\n+|\b(?:but|however)\b/i)){
      let negatedEnd=null;
      for(const match of clause.matchAll(actions)){
        const endOfAction=match.index+match[0].length;
        const coordinatedNegation=negatedEnd!==null&&/^(?:\s+(?:the|this|your|old|previous|existing|mod|version|files|it)){0,5}\s*(?:and(?:\/or)?|or|\/)\s*(?:then\s+)?$/.test(clause.slice(negatedEnd,match.index).toLowerCase());
        if(negatedBefore.test(clause.slice(0,match.index))||negatedAfter.test(clause.slice(endOfAction))||coordinatedNegation){negatedEnd=endOfAction;continue;}
        const start=Math.max(0,match.index-60),end=Math.min(clause.length,Math.max(start+240,match.index+match[0].length));
        return `${start?'…':''}${clause.slice(start,end).trim()}${end<clause.length?'…':''}`;
      }
    }
    return '';
  }
  function prepareChangelogs(changelogs){
    const entries=Array.isArray(changelogs)?changelogs.filter(c=>c&&typeof c==='object').map(c=>[c.version??c.name??'Update',c.changes??c.changelog??c.description??c.text]):Object.entries(changelogs||{});
    entries.sort((a,b)=>compareChangelogVersions(a[0],b[0]));
    return entries.map(([version,changes],index)=>({version,listed:Array.isArray(changes),notes:(Array.isArray(changes)?changes:[changes]).map(change=>{
      const source=change&&typeof change==='object'?change.text??change.description??'':change??'';
      return {source,instruction:index<3?installationInstruction(changelogText(source)):''};
    })}));
  }
  function renderInstallationTag(){
    const entries=detail.changelogEntries.filter(entry=>entry.notes.some(note=>note.instruction));
    const files=detail.files.filter(file=>detail.fileInstructions?.has(fileId(file)));
    if(!entries.length&&!files.length)return '';
    const sources=[entries.length===1?`Version ${entries[0].version}`:entries.length?`${entries.length} versions`:'',files.length?`${files.length} ${files.length===1?'file':'files'}`:''].filter(Boolean);
    const label=`${entries.length+files.length===1?'Installation note':'Installation notes'} · ${sources.join(' · ')}`;
    const notes=[...entries.map(entry=>`Version ${entry.version}: ${entry.notes.find(note=>note.instruction).instruction}`),...files.map(file=>`File ${file.name}: ${detail.fileInstructions.get(fileId(file))}`)];
    const summary=`${entries.length&&files.length?'Recent changelogs and file notes':entries.length?'Recent changelogs':'File notes'} mention a reinstall, clean install, or removal of older files. Read the highlighted ${entries.length?'changelog':'file notes'} before installing.`;
    return `<button class="installation-tag" data-review-installation="${entries.length?'changelog':'files'}" aria-describedby="installation-tag-details" title="${esc([summary,...notes].join('\n'))}">${icon('info')}<span>${esc(label)}</span></button><span class="sr-only" id="installation-tag-details">${esc(summary)}${notes.map(note=>` <span class="installation-tag-note">${esc(note)}</span>`).join('')}</span>`;
  }
  function renderFileCard(file){
    const id=fileId(file),selected=selectedFiles.has(id),at=fileDownloadedAt(file),instruction=detail.fileInstructions?.get(id);
    return `<article class="file-card ${selected?'selected':''}" data-file-card="${id}" data-downloaded-at="${at}"><label class="file-card-head"><input type="checkbox" data-select-file="${id}" ${selected?'checked':''} aria-label="Select ${esc(file.name)}"><span class="file-card-title"><span class="file-title-row"><strong>${esc(file.name)}</strong><span class="file-download-flag ${at?'downloaded':''}" title="${at?'This exact file has a recorded download. Installation is manual.':'No download date is available for this exact file.'}">${fileDownloadFlag(at)}</span></span><span class="file-card-meta"><span class="version-chip">${esc(file.version||'—')}</span><span>${esc(date(file.uploadedAt??file.uploaded_timestamp??file.uploaded_time,true))}</span><span>${bytes(file.size??file.size_in_bytes??Number(file.size_kb||0)*1024)}</span><span class="file-downloaded-date ${at?'':'hidden'}">${at?`Last downloaded ${esc(date(at,true))}`:''}</span></span></span></label><div class="file-card-body">${instruction?`<div class="file-installation-note" tabindex="-1" title="${esc(instruction)}"><span class="file-installation-label">${icon('info')}Installation note</span><div class="rich-text">${richText(file.description)}</div></div>`:`<div class="rich-text">${richText(file.description)||'<span>No file description provided.</span>'}</div>`}<div class="file-card-actions"><button class="text-button" data-preview-file="${id}" aria-expanded="false" aria-controls="file-preview-${id}">Preview file contents</button><button class="button small file-download" data-download-file="${id}">${icon('download')}Get this file</button></div><section class="file-preview hidden" id="file-preview-${id}" aria-label="File contents of ${esc(file.name)}"></section></div></article>`;
  }
  function renderDetailTab(){
    if(!detail)return;const el=$('#detail-tab-body');if(!el)return;const mod=detail.mod;
    if(detailTab==='overview')el.innerHTML=`${mod.summary?`<p class="detail-summary">${esc(mod.summary)}</p>`:''}<div class="rich-text">${richText(mod.description)||'<p>No description provided. Open the mod on Nexus for more information.</p>'}</div><div style="margin-top:22px"><button class="button small" data-open-mod="true">Open on Nexus ${icon('arrow')}</button>${detail.inLibrary?`<button class="text-button remove-mod-link" data-remove-mod="${esc(modKey(mod))}">Remove from local library</button>`:''}</div>`;
    if(detailTab==='files'){
      const groups=new Map();
      for(const file of detail.files){
        if(file===detail.downloadedFile)continue;
        const group=categoryName(file);if(!groups.has(group))groups.set(group,[]);groups.get(group).push(file);
      }
      const order=['Main files','Updates','Optional files','Miscellaneous','Other files','Old versions'];
      const sorted=[...groups].sort((a,b)=>(order.indexOf(a[0])<0?99:order.indexOf(a[0]))-(order.indexOf(b[0])<0?99:order.indexOf(b[0])));
      el.innerHTML=`${detail.download?renderDownloadedFile(detail.downloadedFile):'<p class="file-history-note">Flags track exact files, not installed mods. Older downloads without file-level history show “No download recorded.”</p>'}<div class="files-toolbar"><p><span id="selected-files-count">${selectedFiles.size}</span> files selected</p><button class="button primary small" id="download-selected" ${selectedFiles.size?'':'disabled'}>${icon('download')}Download selected</button></div>`+
        sorted.map(([group,files])=>`<section class="file-group"><h3>${esc(group)}<span>${files.length}</span></h3>${files.map(renderFileCard).join('')}</section>`).join('')+(!detail.files.length?'<p class="subtle-empty">No downloadable files are currently available for this mod.</p>':'');
      for(const id of filePreviews.keys())renderFilePreview(id);
    }
    if(detailTab==='changelog'){
      const entries=detail.changelogEntries;
      const empty=detail.changelogNotice?`<p class="subtle-empty">${esc(detail.changelogNotice)}</p>`:detail.download?'<p class="subtle-empty">No changelog is available for this mod. Check Overview for the author’s notes.</p>':'<p class="subtle-empty">The author hasn’t published a changelog through the API. Check the description and the mod page for release notes or pinned instructions.</p><button class="button small" data-open-mod="true">Open on Nexus '+icon('arrow')+'</button>';
      const noteHtml=(note,tag)=>{
        const html=richText(note.source),attributes=note.instruction?' class="changelog-installation-note" tabindex="-1"':'';
        // A note written as a Markdown bullet list joins the release's own list
        // instead of nesting a second bullet inside each item.
        const template=document.createElement('template');template.innerHTML=html;
        const nodes=[...template.content.childNodes].filter(node=>node.nodeType!==Node.TEXT_NODE||node.textContent.trim());
        const items=tag==='li'&&nodes.length===1&&nodes[0].tagName==='UL'?[...nodes[0].childNodes].filter(node=>node.nodeType!==Node.TEXT_NODE||node.textContent.trim()):[];
        if(items.length&&items.every(node=>node.tagName==='LI'))return items.map(item=>`<li${attributes}>${item.innerHTML}</li>`).join('');
        return `<${tag}${attributes}>${html}</${tag}>`;
      };
      el.innerHTML=entries.length?entries.map(entry=>{
        const saved=entry===detail.downloadedRelease;
        return `<article class="changelog-entry${entry.notes.some(note=>note.instruction)?' changelog-entry-warning':''}${saved?' changelog-entry-downloaded':''}"${saved?' tabindex="-1" aria-labelledby="downloaded-release-heading"':''}><h3${saved?' id="downloaded-release-heading"':''}>Version ${esc(entry.version)}${saved?'<span class="badge current">Downloaded version</span>':''}</h3><div class="rich-text">${entry.listed?`<ul>${entry.notes.map(note=>noteHtml(note,'li')).join('')}</ul>`:entry.notes.map(note=>noteHtml(note,'div')).join('')}</div></article>`;
      }).join(''):empty;
    }
    if(detailTab==='requirements'){
      const requirements=Array.isArray(detail.requirements)?detail.requirements:[];
      el.innerHTML=`<div class="details-note">${icon('info')}<span>${esc(detail.requirementsNotice||'Requirements may also be described in the overview, file notes, or pinned comments. Read the author’s instructions for the complete installation steps.')}</span></div>`+requirements.map(r=>`<article class="requirement-card"><div><strong>${esc(r.name??r.modName??'Requirement')}</strong>${r.notes?`<div class="rich-text">${richText(r.notes)}</div>`:''}</div>${imageUrl(r.url)?`<button class="icon-button" data-open-url="${esc(r.url)}" aria-label="Open requirement on Nexus">${icon('arrow')}</button>`:''}</article>`).join('')+(!requirements.length?'<p class="subtle-empty">No structured requirements are available. This doesn’t confirm the mod has no dependencies.</p>':'')+'<button class="button small" data-open-mod="true">Check requirements on Nexus '+icon('arrow')+'</button>';
    }
    for(const scrollable of $$('.rich-text table,.rich-text pre',el))scrollable.tabIndex=0;
    renderDownloadControls();
  }
  async function downloadFile(id,button){if(!detail)return;const result=await run('startDownload',{gameDomain:modDomain(detail.mod),modId:modId(detail.mod),fileId:Number(id)},button);if(result!==null)toast('Preparing your download…');}
  async function markModReviewed(button){
    if(!detail)return;
    const mod=detail.mod,token=detailToken;
    const result=await run('markReviewed',{gameDomain:modDomain(mod),modId:modId(mod),updatedAt:updated(mod)},button);
    const saved=result?.mods?.find(entry=>modKey(entry)===modKey(mod));
    if(!saved)return;
    toast(needsReview(saved)?'Review saved. A newer update still needs review.':'Marked reviewed.');
    if(token===detailToken){button.innerHTML=`${icon('check')}Reviewed`;button.disabled=true;}
  }
  async function downloadSelected(){
    if(!detail||fileBatch||state.clearingDownloadFolder||!selectedFiles.size)return;
    const batch={token:detailToken,gameDomain:modDomain(detail.mod),modId:modId(detail.mod),ids:[...selectedFiles]};
    fileBatch=batch;renderDownloadControls();let added=0;
    try{
      // The accepted selection keeps its mod identity even if the reader closes or opens another mod.
      for(const id of batch.ids){
        const result=await run('startDownload',{gameDomain:batch.gameDomain,modId:batch.modId,fileId:id});
        if(result!==null){added++;if(detail&&detailToken===batch.token)selectedFiles.delete(id);}
      }
      if(added)toast(`Added ${added} ${added===1?'file':'files'} to the download queue.`);
    }finally{
      fileBatch=null;
      if(detail&&detailToken===batch.token)renderDetailTab();else renderDownloadControls();
    }
  }

  function showDialog(config){
    modalConfig=config;$('#dialog-title').textContent=config.title;$('#dialog-description').textContent=config.description||'';$('#dialog-body').innerHTML=config.body;$('#dialog-submit').textContent=config.submit||'Save';$('#dialog-submit').disabled=false;$('#dialog-error').classList.add('hidden');$('#input-dialog').showModal();
    setTimeout(()=>$('#dialog-body input:not([type=file]), #dialog-body textarea')?.focus(),50);
  }
  function addGame(){showDialog({title:'Add a game',description:'Use the game’s Nexus domain, name, or page link. You can remove games from this strip any time.',body:'<label class="dialog-label" for="dialog-value">Nexus game</label><input class="dialog-input" id="dialog-value" required placeholder="baldursgate3 or nexusmods.com/baldursgate3"><div class="game-results" id="game-results"></div>',submit:'Add game',onSubmit:async()=>{
    const query=$('#dialog-value').value.trim();if(!query)throw new Error('Enter a Nexus game name, domain, or URL.');const result=await rpc('addGame',{query});consume(result);const results=result?.results??result?.gamesFound;if(results?.length){$('#game-results').innerHTML=results.map(g=>`<button type="button" class="game-result" data-add-result="${esc(gameDomain(g))}">${esc(g.name)} ${icon('plus')}</button>`).join('');return false;}toast('Game added to your library.');return true;
  }});}
  function addMod(){showDialog({title:'Add a mod',description:'Paste a Nexus Mods link. This adds it to your local library so you can check its updates.',body:'<label class="dialog-label" for="dialog-value">Mod page URL</label><input class="dialog-input" id="dialog-value" type="url" required placeholder="https://www.nexusmods.com/baldursgate3/mods/123">',submit:'Add to library',onSubmit:async()=>{const url=$('#dialog-value').value.trim();if(!/^https?:\/\/(?:www\.)?nexusmods\.com\//i.test(url))throw new Error('Paste a mod page link from nexusmods.com.');consume(await rpc('addMod',{url}));toast('Mod added. Open it to review files and updates.');return true;}});}
  function importHistory(){showDialog({title:'Import download history',description:'Import mods you downloaded through the Nexus website. Run this again after browser downloads; NexusM records downloads made in the app automatically.',body:`<div class="dialog-options"><button type="button" class="button" id="dialog-website-import">${icon('arrow')}Open Nexus history</button><button type="button" class="button" id="dialog-tracked-import">Import tracked mods</button></div><p class="dialog-tip">Sign in on the Nexus page, then use the import button in that window. You can also paste copied history, saved HTML, or a NexusM JSON backup below.</p><label class="dialog-label" for="dialog-value">History text, HTML, or JSON</label><textarea class="dialog-textarea" id="dialog-value" placeholder="Paste your history here…"></textarea><input type="file" id="dialog-file" class="dialog-file" accept=".json,.html,.htm,.txt,.csv,.tsv"><p class="dialog-tip">For copied text, include mod links where possible. Website history import can preserve your mod download dates. Per-file dates start with downloads through NexusM.</p>`,submit:'Import pasted data',onSubmit:async()=>{const text=$('#dialog-value').value.trim();if(!text)throw new Error('Paste history, choose a file, or use Open Nexus history.');const result=await rpc('importData',{text});consume(result);toast(result?.message||'History imported into your library.');return true;}});}
  async function openWebsiteHistory(button){
    const result=await run('importWebsite',{kind:'history',...(activeGame?{gameDomain:activeGame}:{})},button);
    if(result!==null){if($('#input-dialog').open)$('#input-dialog').close();toast('The Nexus history window is open. Sign in and use its import button.');}
  }
  async function submitDialog(e){e.preventDefault();if(!modalConfig)return;const button=$('#dialog-submit');button.disabled=true;$('#dialog-error').classList.add('hidden');try{const close=await modalConfig.onSubmit();if(close!==false)$('#input-dialog').close();}catch(error){$('#dialog-error').textContent=error.message;$('#dialog-error').classList.remove('hidden');}finally{button.disabled=false;}}

  document.addEventListener('click',async e=>{
    if(e.target.closest('.mod-select-cell'))return;
    const target=e.target.closest('button,a,tr[data-mod-key]');if(!target)return;
    if(target.matches('a')){e.preventDefault();if(target.classList.contains('brand'))navigate('library');else if(target.href)openUrl(target.href);return;}
    if(target.dataset.page){navigate(target.dataset.page);return;}
    if(target.hasAttribute('data-select-game')){cycleGameFilter(target.dataset.selectGame);return;}
    if(target.hasAttribute('data-clear-game-filter')){const restoreFocus=target===document.activeElement;cycleGameFilter('');if(restoreFocus)$('[data-select-game=""]').focus({preventScroll:true});return;}
    if(target.dataset.removeGame){const domain=target.dataset.removeGame;showDialog({title:'Remove this game?',description:`Remove ${gameName(domain)} from your games? Your downloaded archives stay in your folder.`,body:'<p class="dialog-tip">You can add the game again later.</p>',submit:'Remove game',onSubmit:async()=>{consume(await rpc('removeGame',{domain}));return true;}});return;}
    if(target.dataset.modKey){showMod(target.dataset.modKey);return;}
    if(target.dataset.filter){filter=target.dataset.filter;$$('[data-filter]').forEach(b=>b.classList.toggle('active',b===target));renderMods();return;}
    if(target.dataset.detailTab){activateDetailTab(target.dataset.detailTab);return;}
    if(target.hasAttribute('data-downloaded-changelog')){
      activateDetailTab('changelog');
      const entry=$('.changelog-entry-downloaded');
      entry?.focus({preventScroll:true});entry?.scrollIntoView({block:'start'});
      return;
    }
    if(target.hasAttribute('data-review-installation')){const tab=target.dataset.reviewInstallation==='files'?'files':'changelog';activateDetailTab(tab);const note=$(tab==='files'?'.file-installation-note':'.changelog-installation-note');note?.focus({preventScroll:true});note?.scrollIntoView({block:'center',inline:'nearest'});return;}
    if(target.dataset.detailRetry){showMod(target.dataset.detailRetry,detail?.download);return;}
    if(target.hasAttribute('data-open-mod')){if(detail)openUrl(modUrl(detail.mod));return;}
    if(target.dataset.openUrl){openUrl(target.dataset.openUrl);return;}
    if(target.dataset.previewFile){previewFile(target.dataset.previewFile);return;}
    if(target.dataset.retryPreview){previewFile(target.dataset.retryPreview,true);return;}
    if(target.dataset.downloadFile){downloadFile(target.dataset.downloadFile,target);return;}
    if(target.dataset.cancelDownload){run('cancelDownload',{id:target.dataset.cancelDownload},target);return;}
    if(target.dataset.retryDownload){run('retryDownload',{id:target.dataset.retryDownload},target);return;}
    if(target.dataset.downloadDetails){
      const download=state.downloads.find((row,index)=>String(row.id??`entry-${index}`)===target.dataset.downloadDetails);
      const mod=download?.status==='completed'?downloadMod(download):null;
      if(mod)showMod(modKey(mod),download);
      return;
    }
    if(target.dataset.downloadFolder){run('openFolder',{id:target.dataset.downloadFolder});return;}
    if(target.dataset.reviewDownloadUpdate){const update=state.downloadUpdates.find(update=>update.id===target.dataset.reviewDownloadUpdate);if(update)showDownloadUpdate(update);return;}
    if(target.dataset.addResult){const result=await run('addGame',{query:target.dataset.addResult},target);if(result!==null)$('#input-dialog').close();return;}
    if(target.dataset.removeMod){const mod=detail?.mod,token=detailToken;if(mod){const result=await run('removeMod',{gameDomain:modDomain(mod),modId:modId(mod)},target);if(result!==null){if(detailToken===token)closeDetail();toast('Mod removed from your local library.');}}return;}
    const handlers={
      'refresh-button':()=>checkUpdates('refresh',activeGame?{gameDomain:activeGame}:{}),
      'add-game-button':addGame,'game-strip-add':addGame,'add-mod-button':addMod,'empty-add':addMod,
      'sync-games-button':()=>run('syncGames',{},target,'Your Nexus favourite games are synced.'),
      'import-history-button':importHistory,'empty-import':()=>activeGame?openWebsiteHistory(target):importHistory(),'settings-import':importHistory,
      'detail-close':closeDetail,'detail-external':()=>detail&&openUrl(modUrl(detail.mod)),
      'downloads-folder':()=>run('openFolder'),'settings-open-folder':()=>run('openFolder'),
      'clear-downloads-button':async()=>{await run('clearDownloads',{},target);renderDownloads();},
      'clear-download-folder-button':()=>run('clearDownloadFolder',{},target),
      'your-games-only':()=>run('saveSettings',{yourGamesOnly:state.settings.yourGamesOnly===false},target),
      'toggle-key':()=>{const input=$('#api-key');input.type=input.type==='password'?'text':'password';target.textContent=input.type==='password'?'Show':'Hide';},
      'save-key-button':async()=>{const apiKey=$('#api-key').value.trim();if(!apiKey){toast('Paste your personal Nexus API key first.',true);return;}const result=await run('saveSettings',{apiKey},target);if(result!==null){$('#api-key').value='';$('#api-key').type='password';$('#toggle-key').textContent='Show';toast('Connected to Nexus Mods.');await checkUpdates('initialize');}},
      'browse-folder-button':async()=>{const result=await run('browseFolder',{},target);const path=typeof result==='string'?result:result?.path??result?.downloadFolder;if(typeof path==='string'){downloadFolderDraft=path;renderSettings();}},
      'save-folder-button':async()=>{const path=$('#download-folder').value;const result=await run('saveSettings',{downloadFolder:path},target,'Download location saved.');if(result!==null&&$('#download-folder').value===path){downloadFolderDraft=null;renderSettings();}},
      'clear-cache-button':()=>run('clearCache',{},target,'Image cache cleared.'),
      'register-nxm-button':()=>run('registerNxm',{},target,'NexusM now handles Nexus download links on this Windows account.'),
      'mark-reviewed-button':()=>markModReviewed(target),
      'export-button':()=>run('exportData',{},target),
      'dialog-close':()=>$('#input-dialog').close(),'dialog-cancel':()=>$('#input-dialog').close(),
      'download-update-close':()=>actOnDownloadUpdate('dismissDownloadUpdate'),'download-update-keep':()=>actOnDownloadUpdate('dismissDownloadUpdate'),
      'download-update-replace':()=>actOnDownloadUpdate('replaceDownloadUpdate'),'download-update-delete':()=>actOnDownloadUpdate('deleteDownloadUpdate'),
      'dialog-website-import':()=>openWebsiteHistory(target),
      'dialog-tracked-import':async()=>{const result=await run('importTracked',{},target);if(result!==null){$('#input-dialog').close();toast('Tracked mods imported into your local library.');}},
      'download-selected':()=>downloadSelected(target),
      'download-selected-mods':downloadSelectedMods,'floating-download-selected-mods':downloadSelectedMods,'clear-mod-selection':clearModSelection
    };if(handlers[target.id])handlers[target.id]();
  });
  document.addEventListener('change',async e=>{
    const input=e.target;
    if(input.dataset.selectMod){await selectModForDownload(input);return;}
    if(input.dataset.selectFile){const id=Number(input.dataset.selectFile);input.checked?selectedFiles.add(id):selectedFiles.delete(id);input.closest('.file-card').classList.toggle('selected',input.checked);$('#selected-files-count').textContent=selectedFiles.size;renderDownloadControls();}
    if(input.id==='dialog-file'&&input.files?.[0]){try{const file=input.files[0];if(file.size>30*1024*1024)throw new Error('Choose a history or backup file smaller than 30 MB.');$('#dialog-value').value=await file.text();}catch(error){toast(error.message,true);}}
  });
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&detail&&!$('dialog[open]')){e.preventDefault();closeDetail();return;}
    if((e.key==='Enter'||e.key===' ')&&e.target.matches('tr[data-mod-key]')){e.preventDefault();showMod(e.target.dataset.modKey);return;}
    const tab=e.target.closest('[data-detail-tab]');
    if(tab&&['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){
      const tabs=$$('[data-detail-tab]'),index=tabs.indexOf(tab);
      const next=e.key==='Home'?0:e.key==='End'?tabs.length-1:(index+(e.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length;
      e.preventDefault();activateDetailTab(tabs[next].dataset.detailTab,true);return;
    }
    if(e.key==='Tab'&&detail&&!$('dialog[open]')){
      const panel=$('#detail-panel'),focusable=$$('button,input,a[href],select,textarea,summary,[tabindex]',panel).filter(el=>!el.disabled&&el.tabIndex>=0&&el.getClientRects().length);
      const first=focusable[0],last=focusable[focusable.length-1];
      if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus();}
      else if(!panel.contains(document.activeElement)||(!e.shiftKey&&document.activeElement===last)){e.preventDefault();first?.focus();}
    }
  });
  $('#mod-search').addEventListener('input',renderMods);$('#mod-sort').addEventListener('change',renderMods);$('#input-form').addEventListener('submit',submitDialog);$('#detail-scrim').addEventListener('click',closeDetail);
  let floatingDownloadFrame=0;
  const scheduleFloatingDownload=()=>{if(!floatingDownloadFrame)floatingDownloadFrame=requestAnimationFrame(()=>{floatingDownloadFrame=0;renderFloatingDownload();});};
  window.addEventListener('scroll',scheduleFloatingDownload,{passive:true});window.addEventListener('resize',scheduleFloatingDownload);
  $('#download-folder').addEventListener('input',e=>{downloadFolderDraft=e.target.value;});
  $('#download-queue-form').addEventListener('submit',saveQueueSettings);
  for(const input of $$('[data-queue-setting]'))input.addEventListener(input.type==='checkbox'?'change':'input',()=>{
    queueSettingsDraft={...queueSettingsDraft,[input.dataset.queueSetting]:input.type==='checkbox'?input.checked:input.value};queueSettingsRevision++;
    $('#queue-settings-result').textContent='';
  });
  $('#input-dialog').addEventListener('close',maybeShowDownloadUpdate);
  $('#download-update-dialog').addEventListener('cancel',e=>{e.preventDefault();actOnDownloadUpdate('dismissDownloadUpdate');});
  setInterval(checkDownloadedUpdates,30*60*1000);
  setInterval(()=>{if(currentPage==='downloads')renderRetryTimes();},1000);
  document.addEventListener('error',e=>{if(e.target.tagName==='IMG'){e.target.style.display='none';if(e.target.closest('.game-card'))e.target.parentElement.insertAdjacentHTML('afterbegin',`<span class="game-fallback">${icon('game')}<span>${esc(e.target.parentElement.title?.split(' · ')[0]||'Game')}</span></span>`);}},true);

  // Exposed for host-driven refreshes and local smoke tests, never contains the key.
  window.NexusM={setState,receive,navigate,showMod,checkDownloadedUpdates,ready:false};
  try{
    setState(state);
    window.NexusM.ready=true;interfaceReady=true;
    window.removeEventListener('error',reportStartupError);window.removeEventListener('unhandledrejection',reportStartupError);
    try{window.chrome?.webview?.postMessage({action:'uiReady'});}catch{}
    if(window.chrome?.webview)loadLibrary();
  }catch{reportStartupError();}
})();
