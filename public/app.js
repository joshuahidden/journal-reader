/* Apple Journal Reader: all parsing happens in this tab; no export content is sent anywhere. */
const state = { entries: [], objects: [], year: 'all', query: '', assets: new Map(), byName: new Map(), heicUrls: new Set(), heicSupported: null };
const $ = (selector) => document.querySelector(selector);
/* Apple links assets as "../Resources/x.heic" from inside Entries/, so the ".."
   has to be resolved away or nothing ever matches the asset map. */
const cleanPath = (path) => {
  let decoded = String(path); try { decoded = decodeURIComponent(decoded); } catch {} /* A stray % is not worth losing the asset over. */
  const segments = [];
  for (const segment of decoded.replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') segments.pop(); else segments.push(segment);
  }
  return segments.join('/');
};
const baseName = (path) => cleanPath(path).split('/').pop();

$('#zip-input').addEventListener('change', ({ target }) => target.files[0] && loadZip(target.files[0]));
$('#folder-input').addEventListener('change', ({ target }) => loadFiles([...target.files]));
$('#search').addEventListener('input', ({ target }) => { state.query = target.value.toLowerCase().trim(); render(); });
$('#copy-all').addEventListener('click', async () => { const entries=exportEntries(), options=exportOptions(); if(!entries.length){status('No entries fall within that export range.');return;} await copyText(entries.map(entry=>exportText(entry,options)).join('\n\n---\n\n')); flash($('#copy-all'), 'Copied'); });
$('#export-download').addEventListener('click', downloadExport);
const drop = $('#drop-zone');
['dragenter','dragover'].forEach(type => drop.addEventListener(type, event => { event.preventDefault(); drop.classList.add('dragging'); }));
['dragleave','drop'].forEach(type => drop.addEventListener(type, event => { event.preventDefault(); drop.classList.remove('dragging'); }));
/* Backstop for any HEIC the probe misjudged. Image error events do not bubble, but
   they do propagate in the capture phase. */
$('#journal').addEventListener('error', event => { const img = event.target; if (img.tagName === 'IMG' && state.heicUrls.has(img.getAttribute('src'))) img.replaceWith(heicPlaceholder()); }, true);
drop.addEventListener('drop', event => { const file = [...event.dataTransfer.files][0]; if (!file) return; file.name.toLowerCase().endsWith('.zip') ? loadZip(file) : loadFiles([...event.dataTransfer.files]); });

async function loadZip(file) {
  if (!window.JSZip) return showError('The ZIP reader did not load. Check your internet connection once, then reopen this page. Your journal is never uploaded.');
  status('Opening export…');
  try { const zip = await JSZip.loadAsync(file); const files = await Promise.all(Object.values(zip.files).filter(f => !f.dir).map(async f => new File([await f.async('blob')], f.name, { type: mimeFor(f.name) }))); await loadFiles(files); }
  catch (error) { showError(`Could not open this ZIP: ${error.message}`); }
}

async function loadFiles(files) {
  clearObjects(); status('Reading export…');
  /* One pass builds all three indexes. A blob URL hides the file extension, so record
     which ones came from HEIC while we still know, and index by bare filename for the
     dragged-files case where no relative path survives. */
  const assets = new Map(); state.byName = new Map(); state.heicUrls = new Set(); state.objects = []; state.blobs = new Map();
  for (const file of files) {
    const path = cleanPath(file.webkitRelativePath || file.name), url = URL.createObjectURL(file), name = baseName(path);
    state.objects.push(url); /* Track every URL, including any displaced by a duplicate path, so none leaks. */
    assets.set(path, url);
    /* Keep the File itself: exporting reads these directly, because fetching a
       blob: URL from a file:// page is unreliable and the README tells people to
       open index.html straight from disk. */
    state.blobs.set(url, file);
    if (!state.byName.has(name)) state.byName.set(name, url);
  }
  state.assets = assets;
  await findHeicAssets(files);
  /* Match the index/summary check against the filename, not the whole path — anchored
     against "journal/index.html" it never fired, and Apple's index page was being
     rendered as an entry made of links. */
  const htmlFiles = files.filter(file => { const path = cleanPath(file.webkitRelativePath || file.name), name = baseName(path); return /(^|\/)entries\/.+\.html?$/i.test(path) || (/\.html?$/i.test(name) && !/^(index|summary)\.html?$/i.test(name)); });
  if (!htmlFiles.length) return showError('No entry HTML files were found. Expected an Entries folder inside AppleJournalEntries.');
  const resourceJson = await readJsonFiles(files);
  const indexHints = await readIndexHints(files);
  await probeHeicSupport();
  state.entries = (await Promise.all(htmlFiles.map(file => parseEntry(file, assets, resourceJson, indexHints)))).filter(Boolean).sort((a,b) => b.sortDate - a.sortDate);
  if (!state.entries.length) return showError('Entry pages were found, but none could be read.');
  state.year = 'all'; state.query = ''; $('#search').value = ''; $('#drop-zone').hidden = true; $('#controls').hidden = false; $('#export-panel').hidden = false; $('#toc').hidden = false; $('#copy-all').disabled = false; initialiseExportDates();
  status(`${state.entries.length} ${state.entries.length === 1 ? 'entry' : 'entries'} loaded · kept in this browser tab only`); renderYears(); render();
}

async function readJsonFiles(files) { const records=[]; for (const file of files.filter(f => /\.json$/i.test(f.name))) { try { records.push({ name:file.name, data:JSON.parse(await file.text()) }); } catch {} } return records; }
/* Apple's index is the most reliable place for an entry's visible label in some exports. */
async function readIndexHints(files) {
  const index = files.find(f => /(^|\/)index\.html?$/i.test(f.webkitRelativePath || f.name)); const hints = new Map(); if (!index) return hints;
  const indexPath = index.webkitRelativePath || index.name; const doc = new DOMParser().parseFromString(await index.text(), 'text/html');
  doc.querySelectorAll('a[href]').forEach(a => { const href=a.getAttribute('href'); if (!href || !/entries\/.+\.html?$/i.test(href)) return; const target=cleanPath(`${indexPath.split('/').slice(0,-1).join('/')}/${href}`); const text=a.innerText.replace(/\s+/g,' ').trim(); const label=a.getAttribute('aria-label') || a.getAttribute('title') || text; const nearby=a.parentElement?.innerText?.replace(/\s+/g,' ').trim() || ''; const dateValue=findDate(`${label} ${nearby}`); let title=label.replace(dateValue,'').replace(/[|·–—]+/g,' ').trim(); if (!title || normalise(title)===normalise(dateValue)) title=''; hints.set(target,{title,dateValue}); }); return hints;
}
async function parseEntry(file, assets, json, indexHints) {
  const source = await file.text(); const doc = new DOMParser().parseFromString(source, 'text/html');
  doc.querySelectorAll('script,style,link,iframe,object,embed').forEach(el => el.remove()); doc.querySelectorAll('*').forEach(el => [...el.attributes].forEach(a => { if (/^on/i.test(a.name)) el.removeAttribute(a.name); }));
  const hint=indexHints.get(cleanPath(file.webkitRelativePath || file.name)) || {}; const titleNode = doc.querySelector('.title, h1, h2'); const dateNode = doc.querySelector('.pageHeader'); const documentTitle=doc.title && !/^(journal|apple journal|entry)$/i.test(doc.title.trim()) ? doc.title : ''; const rawTitle = doc.querySelector('meta[property="og:title"]')?.content || titleNode?.textContent || hint.title || documentTitle || '';
  if (titleNode && normalise(rawTitle).includes(normalise(titleNode.textContent))) titleNode.remove();
  const timeNode = doc.querySelector('time[datetime], time'); const dateValue = timeNode?.getAttribute('datetime') || timeNode?.textContent || dateNode?.textContent || doc.querySelector('meta[property="article:published_time"], meta[name="date"]')?.content || hint.dateValue || findDate(doc.body.textContent) || findDate(file.name);
  if (timeNode) timeNode.remove(); if (dateNode) dateNode.remove(); const date = parseDate(dateValue); rewriteLinks(doc, file.webkitRelativePath || file.name, assets);
  const body = doc.body.innerHTML.trim(); const text = doc.body.innerText.trim(); if (!text && !body) return null;
  return { id: `entry-${hash(file.name)}`, source:file.webkitRelativePath || file.name, title:cleanTitle(rawTitle, dateValue), date, sortDate:date?.getTime() || 0, body, text, metadata:json.length ? { exportFile:file.name, resourceJsonFiles:json.map(r=>r.name) } : { exportFile:file.name } };
}
/* Three tiers, narrowest first: the resolved path, then a suffix match for exports
   whose asset keys are rooted differently, then the bare filename — which is all we
   get when files are dragged in individually and carry no relative path. */
function assetUrlFor(value, entryPath, assets) {
  const base = entryPath.split('/').slice(0,-1).join('/');
  const cleaned = cleanPath(value);
  const direct = assets.get(cleanPath(`${base}/${value}`)) || assets.get(cleaned);
  if (direct) return direct;
  for (const [path, url] of assets) if (path.endsWith(`/${cleaned}`)) return url;
  return state.byName.get(baseName(value));
}
function rewriteLinks(doc, entryPath, assets) { doc.querySelectorAll('[src],[href]').forEach(el => { for (const attr of ['src','href']) { const value=el.getAttribute(attr); if (!value || /^(data:|blob:|https?:|mailto:|#)/i.test(value)) continue; const url=assetUrlFor(value, entryPath, assets); if (url) el.setAttribute(attr, url); } }); }
function findDate(text='') { const month='(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)'; return text.match(new RegExp(`\\b(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\\s+)?(?:${month}\\s+\\d{1,2},?\\s+\\d{4}|\\d{1,2}\\s+${month}\\s+\\d{4})(?:\\s+(?:at\\s+)?\\d{1,2}:\\d{2}(?:\\s?[AP]M)?)?\\b`,'i'))?.[0] || text.match(/\b(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\b/)?.[0] || ''; }
function parseDate(value) { const dayFirst = String(value||'').match(/(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)?\s*(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})/i); if (dayFirst) { const months=['january','february','march','april','may','june','july','august','september','october','november','december']; return new Date(+dayFirst[3], months.indexOf(dayFirst[2].toLowerCase()), +dayFirst[1]); } const date = value ? new Date(value) : null; return date && !Number.isNaN(+date) ? date : null; }
function cleanTitle(title,date) { title=(title||'').trim().replace(/\s*[|–—-]\s*(Journal|Apple Journal).*$/i,''); return !title || normalise(title)===normalise(date||'') ? 'Untitled entry' : title; }
function normalise(s='') { return s.toLowerCase().replace(/\s+/g,' ').trim(); } function hash(s) { let n=0; for(const c of s)n=(n<<5)-n+c.charCodeAt(0)|0; return Math.abs(n); }
function mimeFor(name) { const ext=name.split('.').pop().toLowerCase(); return ({jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',gif:'image/gif',webp:'image/webp',heic:'image/heic',mov:'video/quicktime',mp4:'video/mp4',m4a:'audio/mp4',caf:'audio/x-caf'})[ext] || 'application/octet-stream'; }
function visibleEntries() { return state.entries.filter(e => (state.year==='all'||String(e.date?.getFullYear())===state.year) && (!state.query || `${e.title} ${e.text}`.toLowerCase().includes(state.query))); }
function renderYears() { const years=[...new Set(state.entries.map(e=>e.date?.getFullYear()).filter(Boolean))].sort((a,b)=>b-a); $('#year-nav').innerHTML=['all',...years].map(year=>`<button data-year="${year}" class="${year===state.year?'active':''}">${year==='all'?'All years':year}</button>`).join(''); $('#year-nav').onclick=e=>{const year=e.target.dataset.year;if(year){state.year=year;renderYears();render();}}; }
function render() { const entries=visibleEntries(), journal=$('#journal'), toc=$('#toc'), template=$('#entry-template'); journal.replaceChildren(); toc.replaceChildren(); if(!entries.length){journal.innerHTML='<p class="empty">No entries match that search.</p>';return;} for(const entry of entries){const node=template.content.cloneNode(true), article=node.querySelector('article');article.id=entry.id;const time=node.querySelector('time');time.dateTime=entry.date?.toISOString()||'';time.textContent=entry.date?new Intl.DateTimeFormat(undefined,{weekday:'long',year:'numeric',month:'long',day:'numeric'}).format(entry.date):'Date unavailable';node.querySelector('h2').textContent=entry.title;const content=node.querySelector('.entry-content');content.innerHTML=entry.body;styleMoodCard(content);styleMapCards(content);markUnsupportedImages(content);node.querySelector('pre').textContent=JSON.stringify(entry.metadata,null,2);node.querySelector('.copy-entry').onclick=async e=>{await copyText(entryText(entry));flash(e.currentTarget,'Copied');};journal.append(node);const a=document.createElement('a');a.href='#'+entry.id;a.textContent=`${time.textContent} · ${entry.title}`;toc.append(a);} }

/* Exports differ between iOS releases. Find the State of Mind block by the
   semantic class names Apple has used, then give it a stable UI. */
function styleMoodCard(content) {
  const card = moodCardIn(content);
  if (!card) return;
  /* Keep Apple's original nodes intact. Their structure varies by iOS version,
     and decorating it is safer than rebuilding it and risking lost labels. */
  card.classList.add('mood-card', 'mood-card--native');
  const step = moodStep(card);
  card.classList.add(step.className);
  card.dataset.mood = step.name;
  card.setAttribute('aria-label', `State of mind: ${step.name}`);
  /* Apple ships the flower as HEIC, which most browsers cannot decode. We already
     know the valence, so draw it in CSS instead of depending on the image.
     Guarded on isMoodElement: moodCardIn can fall back to text heuristics, and a
     false positive here would silently delete somebody's photo. */
  if (isMoodElement(card)) card.querySelector('img')?.replaceWith(moodIcon());
}
/* The extension cannot be trusted: this export ships HEIC files named ".jpeg".
   Sniff the ISO-BMFF brand instead — bytes 4-8 are "ftyp", 8-12 the brand. */
const HEIF_BRANDS = new Set(['heic','heix','heim','heis','hevc','hevm','hevs','mif1','msf1']);
async function isHeicFile(file) {
  try {
    const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    if (head.length < 12) return false;
    const text = (start, end) => String.fromCharCode(...head.slice(start, end));
    return text(4, 8) === 'ftyp' && HEIF_BRANDS.has(text(8, 12).toLowerCase());
  } catch { return false; }
}
async function findHeicAssets(files) {
  const candidates = files.filter(file => !/\.(html?|json|txt|mov|mp4|m4a|caf)$/i.test(file.name));
  await Promise.all(candidates.map(async file => {
    const url = state.assets.get(cleanPath(file.webkitRelativePath || file.name));
    if (url && await isHeicFile(file)) state.heicUrls.add(url);
  }));
}
/* Chrome, Firefox and Edge cannot decode HEIC at any version — it wraps HEVC, which
   only Apple licenses. Rather than embed a test image, probe with one of the export's
   own HEIC files, once per load, before the first render so no broken icon flashes. */
async function probeHeicSupport() {
  const [sample] = state.heicUrls;
  if (!sample) { state.heicSupported = true; return; }
  state.heicSupported = await new Promise(resolve => {
    const probe = new Image();
    probe.onload = () => resolve(probe.naturalWidth > 0);
    probe.onerror = () => resolve(false);
    probe.src = sample;
  });
}
function heicPlaceholder() {
  const box = document.createElement('div');
  box.className = 'asset-placeholder';
  box.innerHTML = '<strong>HEIC image</strong><span>This browser cannot display HEIC. Open this page in Safari to see it.</span>';
  return box;
}
/* Runs after styleMoodCard, so mood flowers are already CSS and never land here. */
function markUnsupportedImages(content) {
  if (state.heicSupported !== false) return;
  content.querySelectorAll('img').forEach(img => { if (state.heicUrls.has(img.getAttribute('src'))) img.replaceWith(heicPlaceholder()); });
}
/* Apple's map thumbnails are HEIC too, and a map raster carries little that the
   place name doesn't already say — so draw a pin and keep the label. */
function styleMapCards(content) {
  for (const card of content.querySelectorAll('[class*="multiPinMap" i]')) {
    card.classList.add('map-card');
    card.querySelectorAll('img').forEach(image => image.remove());
    if (!card.querySelector('.map-pin')) { const pin = document.createElement('div'); pin.className = 'map-pin'; pin.setAttribute('aria-hidden', 'true'); card.prepend(pin); }
    const label = card.querySelector('[class*="Footer" i]');
    if (!label) continue;
    label.classList.add('map-label');
    /* Apple inlines a grey chip background that clashes with the card. */
    label.style.background = ''; label.style.padding = '';
    if (!label.getAttribute('style')) label.removeAttribute('style');
  }
}
function moodIcon() {
  const icon = document.createElement('div');
  icon.className = 'mood-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML = '<span></span><span></span><span></span><i></i>';
  return icon;
}

/* Apple never writes the valence out in words. It stamps the step's colour onto
   the asset as an inline background, so the hue of that swatch is the only
   signal in the export — the seven steps run orange → yellow → green →
   blue-grey → blue → indigo → purple, so the hue angle orders them.
   A step covers a band rather than one hex: #E3E9FD (226.2°) and #E4E8FE
   (230.8°) are both Unpleasant. The cutoffs below the unpleasant end are
   pinned by confirmed entries; the pleasant-side ones are taken from the
   Journal UI ramp and want a wider sample to verify. */
const MOOD_STEPS = [
  { until:46,  name:'Very Pleasant',       className:'mood-very-pleasant' },
  { until:72,  name:'Pleasant',            className:'mood-pleasant' },
  { until:143, name:'Slightly Pleasant',   className:'mood-slightly-pleasant' },
  { until:211, name:'Neutral',             className:'mood-neutral' },
  { until:224, name:'Slightly Unpleasant', className:'mood-slightly-unpleasant' },
  { until:242, name:'Unpleasant',          className:'mood-unpleasant' },
  { until:361, name:'Very Unpleasant',     className:'mood-very-unpleasant' },
];
function moodStep(card) {
  const swatch = [card, ...card.querySelectorAll('[style*="background"]')].find(el => isMoodElement(el) && /background/i.test(el.getAttribute('style') || ''));
  const hue = hueOf(swatch?.style.backgroundColor || '');
  /* Drop Apple's flat tint so our gradient is what paints the card. */
  if (swatch && hue !== null) { swatch.style.backgroundColor = ''; if (!swatch.getAttribute('style')) swatch.removeAttribute('style'); return MOOD_STEPS.find(step => hue < step.until); }
  return moodStepFromText(card.textContent);
}
/* Older exports spelled the step out instead of colouring it. */
function moodStepFromText(text='') { const mood=text.toLowerCase(); const named=name=>MOOD_STEPS.find(step=>step.name===name); if(/very\s+pleasant/.test(mood))return named('Very Pleasant'); if(/slightly\s+pleasant/.test(mood))return named('Slightly Pleasant'); if(/\bpleasant\b/.test(mood))return named('Pleasant'); if(/very\s+unpleasant/.test(mood))return named('Very Unpleasant'); if(/slightly\s+unpleasant/.test(mood))return named('Slightly Unpleasant'); if(/\bunpleasant\b/.test(mood))return named('Unpleasant'); return named('Neutral'); }
function hueOf(colour='') {
  const hex = colour.trim().match(/^#([0-9a-f]{3,8})$/i)?.[1];
  let channels;
  if (hex) { const full = hex.length < 6 ? [...hex.slice(0,3)].map(c => c+c).join('') : hex.slice(0,6); channels = [0,2,4].map(i => parseInt(full.slice(i,i+2),16)); }
  else { const parts = colour.match(/\d+(?:\.\d+)?/g); if (!parts || parts.length < 3) return null; channels = parts.slice(0,3).map(Number); }
  if (channels.some(Number.isNaN)) return null;
  const [r,g,b] = channels, max = Math.max(r,g,b), min = Math.min(r,g,b), delta = max - min;
  if (!delta) return null; /* A pure grey carries no valence. */
  const hue = max === r ? 60*(((g-b)/delta)%6) : max === g ? 60*(((b-r)/delta)+2) : 60*(((r-g)/delta)+4);
  return (hue + 360) % 360;
}
function isMoodElement(el) { return /(?:mood|emotion|feeling|state[-_ ]?of[-_ ]?mind)/i.test(`${el.className || ''} ${[...el.attributes].map(a => `${a.name} ${a.value}`).join(' ')}`); }
function moodCardIn(content) {
  /* When Apple has stamped the valence colour onto an asset, that element is the
     card. Climbing above it would swallow the photos, videos and maps sitting
     beside it in the same asset grid. */
  const stamped = [...content.querySelectorAll('[style*="background"]')].find(isMoodElement);
  if (stamped) return stamped;

  const labelled = [...content.querySelectorAll('[class],[data-mood],[data-emotion],[data-feeling]')].filter(isMoodElement);
  const labelledText = [...content.querySelectorAll('*')]
    .filter(el => /\b(?:emotion|mood|feeling)\b\s*(?:[·•]\s*)?\d{1,2}:\d{2}(?:\s*[ap]\.?(?:m\.)?)?/i.test(el.textContent || ''));
  const marker = [...labelled, ...labelledText].find(el => (el.textContent || '').trim().length < 360);
  if (!marker) return;

  let card = marker;
  for (let parent = marker.parentElement; parent && parent !== content; parent = parent.parentElement) {
    const length = (parent.textContent || '').trim().length;
    if (length > 360) break;
    card = parent;
  }
  return (card.textContent || '').trim() ? card : null;
}
function initialiseExportDates() { const dated=state.entries.filter(entry=>entry.date).map(entry=>entry.date).sort((a,b)=>a-b); if(!dated.length)return; const dateValue=date=>`${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`; const first=dateValue(dated[0]), last=dateValue(dated.at(-1)); $('#export-start').min=first; $('#export-start').max=last; $('#export-end').min=first; $('#export-end').max=last; $('#export-start').value=first; $('#export-end').value=last; }
function exportEntries() { const start=$('#export-start').value ? new Date(`${$('#export-start').value}T00:00:00`) : null, end=$('#export-end').value ? new Date(`${$('#export-end').value}T23:59:59`) : null; return state.entries.filter(entry=>(!start || !entry.date || entry.date>=start) && (!end || !entry.date || entry.date<=end)); }
function exportBody(entry, options) { const doc=new DOMParser().parseFromString(`<body>${entry.body}</body>`,'text/html'), mood=moodCardIn(doc.body); if(!options.includeMood)mood?.remove(); if(!options.includeAttachments)doc.querySelectorAll('img,video,audio,picture,source').forEach(asset=>{if(!mood?.contains(asset))asset.remove();}); return doc.body; }
function exportDate(entry) { return entry.date ? new Intl.DateTimeFormat(undefined,{weekday:'long',year:'numeric',month:'long',day:'numeric'}).format(entry.date) : 'Date unavailable'; }
function exportText(entry, options) { const body=exportBody(entry,options).textContent.trim(); return `${options.includeDates?`${exportDate(entry)}\n`:''}${entry.title}\n\n${body}`.trim(); }
function escapeHtml(value='') { const box=document.createElement('div'); box.textContent=value; return box.innerHTML; }
function exportOptions() { return { includeMood:$('#export-mood').checked,includeAttachments:$('#export-attachments').checked,includeDates:$('#export-dates').checked,format:$('#export-format').value }; }
const EXPORT_CSS = `body{max-width:760px;margin:3rem auto;padding:0 1.25rem;color:#2c2a44;background:#fef4f2;font:18px/1.65 Georgia,serif}article{padding:2rem 0;border-bottom:1px solid #f0dfdc}h1{font:700 2rem system-ui,sans-serif;padding-bottom:.6rem;border-bottom:3px solid;border-image:linear-gradient(135deg,#ff8a85,#d58ead 48%,#7582d4) 1}h2{margin:.2rem 0 1rem;font:700 1.45rem system-ui,sans-serif}time{color:#4f57bc;font:600 .82rem system-ui,sans-serif}.mood-card{position:relative;overflow:hidden;min-height:104px;margin:0 0 1.5rem;padding:1.1rem 1.3rem;border-radius:1.25rem;color:#2f2c39;background:radial-gradient(115% 135% at 50% 38%,var(--mood-glow) 0%,var(--mood-mid) 46%,var(--mood-edge) 100%)}.mood-card p{color:#3b3746}.mood-card--native>*{position:relative;z-index:1}.mood-very-pleasant{--mood-glow:#fdf3e0;--mood-mid:#f7d193;--mood-edge:#efa947}.mood-pleasant{--mood-glow:#f7f5d4;--mood-mid:#e3e097;--mood-edge:#cdc95d}.mood-slightly-pleasant{--mood-glow:#eef5e2;--mood-mid:#ccdfac;--mood-edge:#a6c87a}.mood-neutral{--mood-glow:#eef4f6;--mood-mid:#ccdbe2;--mood-edge:#aec4cf}.mood-slightly-unpleasant{--mood-glow:#eaeffb;--mood-mid:#c6d2ee;--mood-edge:#a3b5e0}.mood-unpleasant{--mood-glow:#e5e6f9;--mood-mid:#c1c3ec;--mood-edge:#a0a3df}.mood-very-unpleasant{--mood-glow:#f0e8f8;--mood-mid:#d2c2e9;--mood-edge:#b29ed7}.mood-card--native[data-mood]:before{content:"State of mind · " attr(data-mood)}.mood-card--native:before{content:"State of mind";display:block;margin-bottom:.4rem;color:#5d596b;font:700 .7rem system-ui,sans-serif;letter-spacing:.08em;text-transform:uppercase}.mood-card--native img{max-width:76px;max-height:76px;float:right;margin:0 0 .4rem 1rem}.mood-card--native:after{content:"";display:block;clear:both}.mood-icon{position:absolute;z-index:0;display:grid;right:1.15rem;top:50%;width:104px;height:104px;transform:translateY(-50%);place-items:center}.mood-icon span{position:absolute;width:37px;height:89px;border-radius:100% 0 100% 0;background:linear-gradient(145deg,#fff,var(--mood-edge));box-shadow:inset 1px 1px #fff9,0 2px 5px #51458240;transform:rotate(var(--petal-angle))}.mood-icon span:nth-child(1){--petal-angle:0deg}.mood-icon span:nth-child(2){--petal-angle:60deg}.mood-icon span:nth-child(3){--petal-angle:120deg}.mood-icon i{position:relative;z-index:1;width:26px;height:26px;border:3px solid #fff;border-radius:50%;background:var(--mood-edge);box-shadow:0 2px 7px #40356c40}.map-card{position:relative;display:flex;align-items:center;gap:.85rem;margin:1rem 0;padding:.9rem 1.15rem;overflow:hidden;border:1px solid #ece0e3;border-radius:.55rem;background:#fbf5f4}.map-card:before{content:"";position:absolute;inset:0;background-image:linear-gradient(#4a42700d 1px,transparent 1px),linear-gradient(90deg,#4a42700d 1px,transparent 1px);background-size:24px 24px}.map-card>*{position:relative}.map-pin{flex:0 0 auto;width:24px;height:24px}.map-pin:before{content:"";position:absolute;inset:0;border-radius:50% 50% 50% 0;background:#f2635f;box-shadow:0 4px 8px #4a427029;transform:rotate(-45deg)}.map-pin:after{content:"";position:absolute;left:8px;top:8px;width:8px;height:8px;border-radius:50%;background:#fbf5f4}.map-label{color:#2c2a44;font:600 .92rem/1.35 system-ui,sans-serif}.asset-placeholder{display:grid;gap:.3rem;margin:1rem 0;padding:1.1rem 1.25rem;border:1px dashed #d7c9d8;border-radius:.35rem;background:#fbf3f1;color:#67637f;font:.85rem/1.45 system-ui,sans-serif}.asset-placeholder strong{color:#2c2a44}article img,article video{display:block;max-width:100%;max-height:440px;width:auto;height:auto;border-radius:.35rem}@media(max-width:700px){article img,article video{max-height:none}}`;
/* Blob URLs die with this tab, so a downloaded export that references them shows
   nothing. Inline each asset instead, reusing one data URI per source file. */
/* Base64 inflates by a third, and most of an export's weight is video. Past this
   the file stops being openable, so link the asset out instead of embedding it. */
const EXPORT_INLINE_MAX = 2 * 1024 * 1024;
function blobToDataUri(blob) { return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error || new Error('read failed')); reader.readAsDataURL(blob); }); }
function omittedAsset(reason) { const box = document.createElement('div'); box.className = 'asset-placeholder'; box.innerHTML = `<strong>Attachment not embedded</strong><span>${escapeHtml(reason)} It is still in your original export.</span>`; return box; }
async function resolveInline(url, cache) {
  if (!cache.has(url)) {
    const file = state.blobs.get(url);
    if (!file) cache.set(url, { skip: 'This attachment could not be read.' });
    else if (file.size > EXPORT_INLINE_MAX) cache.set(url, { skip: `${formatSize(file.size)} is too large to embed.` });
    else cache.set(url, await blobToDataUri(file).then(uri => ({ uri })).catch(() => ({ skip: 'This attachment could not be read.' })));
  }
  return cache.get(url);
}
/* Anything still pointing at a blob: URL is dead the moment this tab closes, so
   every one of them has to be inlined or removed before the file is written. */
async function inlineAssets(root, cache, tally) {
  for (const el of root.querySelectorAll('[src]')) {
    const src = el.getAttribute('src');
    if (!src || !src.startsWith('blob:')) continue;
    const result = await resolveInline(src, cache);
    if (result.uri) { el.setAttribute('src', result.uri); tally.embedded++; }
    else { el.replaceWith(omittedAsset(result.skip)); tally.omitted++; }
  }
  for (const el of root.querySelectorAll('[href]')) {
    const href = el.getAttribute('href');
    if (!href || !href.startsWith('blob:')) continue;
    const result = await resolveInline(href, cache);
    if (result.uri) el.setAttribute('href', result.uri);
    else el.replaceWith(...el.childNodes); /* Keep the text, drop the dead link. */
  }
}
async function downloadExport() {
  const entries = exportEntries(), options = exportOptions();
  if (!entries.length) { status('No entries fall within that export range.'); return; }
  const button = $('#export-download'), isHtml = options.format === 'html';
  button.disabled = true;
  try {
    const tally = { embedded: 0, omitted: 0 };
    /* Built as an array so the finished document is never also held as one giant
       string — Blob concatenates the parts off-heap. */
    let parts;
    if (isHtml) {
      const cache = new Map();
      parts = [`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Journal export</title><style>${EXPORT_CSS}</style><main><h1>Journal export</h1>`];
      for (const [index, entry] of entries.entries()) {
        const body = exportBody(entry, options);
        if (options.includeMood) styleMoodCard(body);
        styleMapCards(body);
        if (options.includeAttachments) await inlineAssets(body, cache, tally);
        parts.push(`<article>${options.includeDates ? `<time>${escapeHtml(exportDate(entry))}</time>` : ''}<h2>${escapeHtml(entry.title)}</h2>${body.innerHTML}</article>`);
        status(`Building export… entry ${index + 1} of ${entries.length}`);
        if (index % 4 === 3) await new Promise(requestAnimationFrame); /* Let the status line paint. */
      }
      parts.push('</main></html>');
    } else parts = [entries.map(entry => exportText(entry, options)).join('\n\n---\n\n')];
    const suffix = isHtml ? 'html' : 'txt', mime = isHtml ? 'text/html' : 'text/plain';
    const blob = new Blob(parts, { type: `${mime};charset=utf-8` }), url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = `journal-export-${$('#export-start').value || 'all'}-to-${$('#export-end').value || 'all'}.${suffix}`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    const notes = [`${formatSize(blob.size)}`];
    if (tally.embedded) notes.push(`${tally.embedded} attachment${tally.embedded === 1 ? '' : 's'} embedded`);
    if (tally.omitted) notes.push(`${tally.omitted} left out as too large`);
    status(`${entries.length} ${entries.length === 1 ? 'entry' : 'entries'} exported locally · ${notes.join(' · ')}.`);
  } catch (error) { showError(`Could not build the export: ${error.message}`); }
  finally { button.disabled = false; }
}
function formatSize(bytes) { return bytes >= 1048576 ? `${(bytes/1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes/1024))} KB`; }
function entryText(entry) { return `${entry.date?new Intl.DateTimeFormat(undefined,{weekday:'long',year:'numeric',month:'long',day:'numeric'}).format(entry.date):'Date unavailable'}\n${entry.title}\n\n${entry.text}`; }
async function copyText(text) { await navigator.clipboard.writeText(text); } function flash(el,text){const original=el.textContent;el.textContent=text;setTimeout(()=>el.textContent=original,1500);} function status(text){$('#summary').textContent=text;} function showError(text){status(text);$('#journal').innerHTML=`<p class="empty">${text}</p>`;} function clearObjects(){state.objects.forEach(URL.revokeObjectURL);state.objects=[];}
