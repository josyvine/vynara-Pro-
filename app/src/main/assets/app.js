    import * as THREE from 'three';
    import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
    import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
    import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
    import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

    const STORAGE_KEY = 'vynara_pro_state_v1';
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

    // ---------------------------------------------------------
    // Persistent Settings & Multi-Key Rotation Store
    // ---------------------------------------------------------
    const defaultSettings = () => ({
      keys: [],
      activeKeyIndex: 0,
      rotationMode: 'round-robin',
      models: [],
      selectedModel: 'gemini-4-hydrogen',
      fallbackModel: 'auto', // 'auto' | 'none' | '<modelId>'
      customModel: '',
      showAllModels: false,
      thinkingLevel: 'default', // 'default' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'
      maxOutputTokens: 65536, // 1024..1048576
      pacingMs: 350,
      reqTimeoutSec: 90,
      maxRetryRounds: 3,
      maxContinuations: 4,
      animStyle: 'pop',
      envPreset: 'dark',
      imgMaxSize: 1024,
      temperature: 0.45,
      autoFix: true,
      autoContinue: true,
      lowEndGpu: false,
      logPos: null
    });

    function loadSettings() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return defaultSettings();
        return { ...defaultSettings(), ...JSON.parse(raw) };
      } catch {
        return defaultSettings();
      }
    }

    let settings = loadSettings();
    function saveSettings() {
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch {}
    }

    function getActiveModelId() {
      const custom = (settings.customModel || '').trim();
      if (custom) return custom.replace(/^models\//, '');
      return (settings.selectedModel || 'gemini-4-hydrogen').replace(/^models\//, '');
    }

    function clampMaxTokens(val) {
      const n = Math.round(Number(val) || 65536);
      return Math.min(Math.max(n, 1024), 1048576);
    }

    function getEffectiveMaxOutputTokens() {
      return clampMaxTokens(settings.maxOutputTokens);
    }

    function getFallbackModelCandidates(primaryId) {
      const list = [primaryId];
      if (settings.fallbackModel === 'none') return list;

      if (settings.fallbackModel && settings.fallbackModel !== 'auto') {
        const fb = settings.fallbackModel.replace(/^models\//, '');
        if (fb && fb !== primaryId) list.push(fb);
        return list;
      }

      const filtered = getFilteredModels().map((m) => m.id).filter((id) => id !== primaryId);
      for (const id of filtered) {
        if (list.length >= 3) break;
        list.push(id);
      }
      if (list.length === 1) {
        for (const alt of ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-2.5-flash']) {
          if (alt !== primaryId && !list.includes(alt)) list.push(alt);
          if (list.length >= 2) break;
        }
      }
      return list;
    }

    function maskKey(k) {
      if (!k || k.length < 10) return '••••';
      return `${k.slice(0, 6)}••••••${k.slice(-4)}`;
    }

    function escapeHtml(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function fmtBytes(n) {
      if (!n || n < 1024) return `${n || 0}B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
      return `${(n / (1024 * 1024)).toFixed(2)}MB`;
    }

    function fmtTokShort(n) {
      const v = Number(n) || 0;
      if (v >= 1000000) return `${(v / 1048576).toFixed(v % 1048576 === 0 ? 0 : 1)}M`;
      if (v >= 1000) return `${Math.round(v / 1024)}k`;
      return String(v);
    }

    const $ = (id) => document.getElementById(id);

    // ---------------------------------------------------------
    // Deep Diagnostic Logger + Floating Draggable Circle Bubble
    // ---------------------------------------------------------
    const MAX_LOGS = 450;
    let diagLogs = [];
    let logFilter = 'ALL';
    let logSearch = '';
    let logAutoScroll = true;
    let logOverlayOpen = false;
    let unreadErrCount = 0;
    let unreadWarnCount = 0;
    let totalErrCount = 0;
    let totalWarnCount = 0;
    let logRenderRaf = 0;
    let lastLogTime = performance.now();

    const telemetry = {
      phase: 'IDLE',
      phaseKind: '',
      reqStartMs: 0,
      ttfbMs: null,
      httpStatus: '—',
      keyLabel: '—',
      model: '—',
      thinking: 'default',
      maxTok: 65536,
      txBytes: 0,
      rxBytes: 0,
      chunks: 0,
      thoughtChars: 0,
      codeChars: 0,
      passNum: 1
    };

    const logFab = $('log-fab');
    const logFabBadge = $('log-fab-badge');
    const logFabSub = $('log-fab-sub');
    const logOverlay = $('log-overlay');
    const logListEl = $('log-list');
    const logSubtitleEl = $('log-subtitle');

    function nowTimeStr() {
      const d = new Date();
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
    }

    function updateTelemetryUI() {
      const phaseEl = $('tel-phase');
      phaseEl.textContent = telemetry.phase;
      phaseEl.className = `tel-v ${telemetry.phaseKind || ''}`;

      const elapsed = telemetry.reqStartMs > 0 ? ((performance.now() - telemetry.reqStartMs) / 1000).toFixed(1) + 's' : '0.0s';
      const ttfb = telemetry.ttfbMs !== null ? `${telemetry.ttfbMs}ms` : (telemetry.reqStartMs > 0 && isBuilding ? 'wait…' : '—');
      $('tel-time').textContent = `${elapsed} / ${ttfb}`;

      $('tel-http').textContent = `${telemetry.httpStatus} · ${telemetry.keyLabel}`;
      $('tel-http').className = `tel-v ${String(telemetry.httpStatus).startsWith('2') ? 'ok' : (/^[45]/.test(String(telemetry.httpStatus)) ? 'err' : '')}`;

      const thLabel = telemetry.thinking && telemetry.thinking !== 'default' ? telemetry.thinking : 'auto';
      $('tel-model').textContent = `${telemetry.model || getActiveModelId()} (${thLabel})`;
      $('tel-bytes').textContent = `${fmtBytes(telemetry.txBytes)} / ${fmtBytes(telemetry.rxBytes)}`;
      $('tel-chunks').textContent = `P${telemetry.passNum} / ${fmtTokShort(telemetry.maxTok)} / ${telemetry.thoughtChars}ch`;

      $('btn-log-stop').classList.toggle('show', isBuilding);
      $('btn-log-resume').style.display = (!isBuilding && canResumeBuild()) ? 'inline-flex' : 'none';
      logSubtitleEl.textContent = `${diagLogs.length} events · ${totalErrCount} err · ${totalWarnCount} warn · ${navigator.onLine ? 'Online' : 'OFFLINE'}`;

      logFab.classList.toggle('busy', isBuilding && unreadErrCount === 0);
      if (isBuilding && telemetry.reqStartMs > 0) {
        logFabSub.textContent = `${Math.floor((performance.now() - telemetry.reqStartMs) / 1000)}s`;
      } else {
        logFabSub.textContent = 'LOG';
      }

      if (unreadErrCount > 0) {
        logFab.classList.add('err');
        logFab.classList.remove('warn');
        logFabBadge.textContent = unreadErrCount > 99 ? '99+' : String(unreadErrCount);
        logFabBadge.className = 'show err';
      } else if (unreadWarnCount > 0) {
        logFab.classList.remove('err');
        logFab.classList.add('warn');
        logFabBadge.textContent = unreadWarnCount > 99 ? '99+' : String(unreadWarnCount);
        logFabBadge.className = 'show warn';
      } else {
        logFab.classList.remove('err', 'warn');
        if (diagLogs.length > 0 && !logOverlayOpen) {
          logFabBadge.textContent = diagLogs.length > 99 ? '99+' : String(diagLogs.length);
          logFabBadge.className = 'show';
        } else {
          logFabBadge.className = '';
        }
      }
    }

    function addLog(cat, msg, detail = null, hint = '') {
      lastLogTime = performance.now();
      let detailStr = '';
      if (detail !== null && detail !== undefined) {
        if (typeof detail === 'string') detailStr = detail;
        else if (detail instanceof Error) detailStr = `${detail.name}: ${detail.message}\n${detail.stack || ''}`;
        else {
          try { detailStr = JSON.stringify(detail, null, 2); } catch { detailStr = String(detail); }
        }
      }

      const entry = {
        id: `l_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        ts: nowTimeStr(),
        cat,
        msg: String(msg),
        detail: detailStr,
        hint: String(hint || ''),
        open: cat === 'ERR'
      };

      diagLogs.push(entry);
      if (diagLogs.length > MAX_LOGS) diagLogs.shift();

      if (cat === 'ERR') {
        totalErrCount++;
        if (!logOverlayOpen) unreadErrCount++;
      } else if (cat === 'WARN') {
        totalWarnCount++;
        if (!logOverlayOpen) unreadWarnCount++;
      }

      updateTelemetryUI();
      if (logOverlayOpen) scheduleLogRender();
    }

    function scheduleLogRender() {
      if (logRenderRaf) return;
      logRenderRaf = requestAnimationFrame(() => {
        logRenderRaf = 0;
        renderLogList();
      });
    }

    function renderLogList() {
      const q = logSearch.trim().toLowerCase();
      const filtered = diagLogs.filter((e) => {
        if (logFilter !== 'ALL' && e.cat !== logFilter) return false;
        if (q && !`${e.cat} ${e.msg} ${e.detail} ${e.hint}`.toLowerCase().includes(q)) return false;
        return true;
      });

      if (filtered.length === 0) {
        logListEl.innerHTML = `<div style="text-align:center;color:var(--text-dim);padding:26px 12px;font-size:12px;">No matching log events.</div>`;
        return;
      }

      const wasNearBottom = logListEl.scrollHeight - logListEl.scrollTop - logListEl.clientHeight < 60;
      logListEl.innerHTML = filtered.map((e) => {
        const hasDetail = !!(e.detail || e.hint);
        return `
          <div class="log-entry cat-${e.cat} ${e.open && hasDetail ? 'open' : ''}" data-log-id="${e.id}">
            <div class="log-row-head">
              <span class="log-ts">${e.ts}</span>
              <span class="log-tag">${e.cat}</span>
              <span class="log-msg">${escapeHtml(e.msg)}</span>
              ${hasDetail ? `<span class="log-expand-ind">${e.open ? '▾' : '▸'}</span>` : ''}
            </div>
            ${hasDetail ? `
              <div class="log-detail">
                ${e.hint ? `<div class="log-hint"><strong>Hint:</strong> ${escapeHtml(e.hint)}</div>` : ''}
                ${e.detail ? `<div style="margin-top:${e.hint ? '6px' : '0'}">${escapeHtml(e.detail)}</div>` : ''}
              </div>
            ` : ''}
          </div>
        `;
      }).join('');

      if (logAutoScroll && (wasNearBottom || filtered.length < 20)) {
        logListEl.scrollTop = logListEl.scrollHeight;
      }
    }

    logListEl.addEventListener('click', (e) => {
      const head = e.target.closest('.log-row-head');
      if (!head) return;
      const item = head.parentElement;
      const entry = diagLogs.find((x) => x.id === item.dataset.logId);
      if (!entry || (!entry.detail && !entry.hint)) return;
      entry.open = !entry.open;
      item.classList.toggle('open', entry.open);
      const ind = head.querySelector('.log-expand-ind');
      if (ind) ind.textContent = entry.open ? '▾' : '▸';
    });

    function openLogOverlay() {
      logOverlayOpen = true;
      unreadErrCount = 0;
      unreadWarnCount = 0;
      logOverlay.classList.add('open');
      logFab.classList.add('hidden');
      updateTelemetryUI();
      renderLogList();
      if (logAutoScroll) requestAnimationFrame(() => { logListEl.scrollTop = logListEl.scrollHeight; });
    }

    function minimizeLogOverlay() {
      logOverlayOpen = false;
      logOverlay.classList.remove('open');
      logFab.classList.remove('hidden');
      clampFabPosition();
      updateTelemetryUI();
    }

    function clampFabPosition(x = null, y = null) {
      const size = 56, pad = 8;
      const maxX = Math.max(pad, window.innerWidth - size - pad);
      const maxY = Math.max(pad, window.innerHeight - size - 68);
      const rect = logFab.getBoundingClientRect();
      const targetX = x !== null ? x : (settings.logPos?.x ?? rect.left ?? 14);
      const targetY = y !== null ? y : (settings.logPos?.y ?? rect.top ?? window.innerHeight * 0.56);
      const cx = Math.min(Math.max(pad, targetX), maxX);
      const cy = Math.min(Math.max(54, targetY), maxY);
      logFab.style.left = `${cx}px`;
      logFab.style.top = `${cy}px`;
      logFab.style.right = 'auto';
      logFab.style.bottom = 'auto';
    }

    if (settings.logPos && typeof settings.logPos.x === 'number') clampFabPosition(settings.logPos.x, settings.logPos.y);
    else clampFabPosition(14, Math.round(window.innerHeight * 0.56));
    window.addEventListener('resize', () => clampFabPosition());

    let fabDrag = null;
    logFab.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const rect = logFab.getBoundingClientRect();
      fabDrag = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, origX: rect.left, origY: rect.top, moved: false };
      try { logFab.setPointerCapture(e.pointerId); } catch {}
    });

    logFab.addEventListener('pointermove', (e) => {
      if (!fabDrag || e.pointerId !== fabDrag.pointerId) return;
      const dx = e.clientX - fabDrag.startX, dy = e.clientY - fabDrag.startY;
      if (!fabDrag.moved && Math.hypot(dx, dy) > 8) {
        fabDrag.moved = true;
        logFab.classList.add('dragging');
      }
      if (fabDrag.moved) {
        e.preventDefault();
        clampFabPosition(fabDrag.origX + dx, fabDrag.origY + dy);
      }
    });

    function endFabDrag(e) {
      if (!fabDrag || e.pointerId !== fabDrag.pointerId) return;
      const wasMoved = fabDrag.moved;
      try { logFab.releasePointerCapture(e.pointerId); } catch {}
      logFab.classList.remove('dragging');
      if (wasMoved) {
        const rect = logFab.getBoundingClientRect();
        settings.logPos = { x: Math.round(rect.left), y: Math.round(rect.top) };
        saveSettings();
      } else {
        openLogOverlay();
      }
      fabDrag = null;
    }
    logFab.addEventListener('pointerup', endFabDrag);
    logFab.addEventListener('pointercancel', endFabDrag);

    $('btn-log-minimize').addEventListener('click', minimizeLogOverlay);
    $('status-pill').addEventListener('click', openLogOverlay);
    window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && logOverlayOpen) minimizeLogOverlay(); });

    $('log-filters').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-flt]');
      if (!btn) return;
      logFilter = btn.dataset.flt;
      document.querySelectorAll('#log-filters button').forEach((b) => b.classList.toggle('active', b === btn));
      renderLogList();
    });
    $('log-search').addEventListener('input', (e) => { logSearch = e.target.value; renderLogList(); });
    $('btn-log-autoscroll').addEventListener('click', (e) => {
      logAutoScroll = !logAutoScroll;
      e.currentTarget.classList.toggle('active', logAutoScroll);
      if (logAutoScroll) logListEl.scrollTop = logListEl.scrollHeight;
    });
    $('btn-log-clear').addEventListener('click', () => {
      diagLogs = []; totalErrCount = 0; totalWarnCount = 0; unreadErrCount = 0; unreadWarnCount = 0;
      addLog('SYS', 'Diagnostic log cleared.'); renderLogList();
    });
    $('btn-log-stop').addEventListener('click', () => {
      if (isBuilding) {
        abortBuild();
        addLog('WARN', 'Build paused manually from Log screen — tap Resume anytime.');
        setStatus('Paused', 'warn');
      }
    });
    $('btn-log-resume').addEventListener('click', () => { minimizeLogOverlay(); resumeIncompleteBuild(); });

    function buildDiagnosticReportText() {
      const conn = navigator.connection ? `${navigator.connection.effectiveType || '?'} / rtt=${navigator.connection.rtt ?? '?'}ms / dl=${navigator.connection.downlink ?? '?'}Mbps` : 'n/a';
      const header = [
        '=== Vynara Pro DIAGNOSTIC REPORT ===',
        `Time: ${new Date().toISOString()}`,
        `Origin: ${location.href}`,
        `Online: ${navigator.onLine} | Connection: ${conn}`,
        `UA: ${navigator.userAgent}`,
        `Viewport: ${window.innerWidth}x${window.innerHeight} @${window.devicePixelRatio}x`,
        `Primary Model: ${getActiveModelId()} | Fallback: ${settings.fallbackModel}`,
        `Thinking Level: ${settings.thinkingLevel} | Max Output Tokens: ${getEffectiveMaxOutputTokens()}`,
        `Keys configured: ${settings.keys.length} | Active idx: #${settings.activeKeyIndex + 1} | Mode: ${settings.rotationMode}`,
        `Telemetry: phase=${telemetry.phase}, pass=P${telemetry.passNum}, http=${telemetry.httpStatus}, ttfb=${telemetry.ttfbMs}ms, tx=${telemetry.txBytes}B, rx=${telemetry.rxBytes}B, chunks=${telemetry.chunks}, thought=${telemetry.thoughtChars}ch`,
        '==================================',
        ''
      ].join('\n');
      const lines = diagLogs.map((e) => {
        let out = `[${e.ts}] [${e.cat}] ${e.msg}`;
        if (e.hint) out += `\n  HINT: ${e.hint}`;
        if (e.detail) out += `\n  DETAIL: ${e.detail.replace(/\n/g, '\n    ')}`;
        return out;
      });
      return header + lines.join('\n');
    }

    $('btn-log-copy').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(buildDiagnosticReportText()); toast('Full diagnostic log copied!', 'ok', 2000); }
      catch { toast('Clipboard copy blocked — use Save .txt.', 'warn'); }
    });
    function arrayBufferToBase64(buffer) {
      const bytes = new Uint8Array(buffer);
      let binary = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return btoa(binary);
    }

    function saveBytesSmart(fileName, mimeType, bytesOrBuffer) {
      if (window.VynaraNative && typeof window.VynaraNative.saveFileBase64 === 'function') {
        try {
          const b64 = arrayBufferToBase64(bytesOrBuffer);
          const rawRes = window.VynaraNative.saveFileBase64(fileName, mimeType, b64);
          const parsed = JSON.parse(rawRes || '{}');
          toast(parsed.message || (parsed.ok ? `Saved ${fileName}` : 'Save failed'), parsed.ok ? 'ok' : 'err', 3400);
          return true;
        } catch (err) {
          addLog('ERR', `Native save bridge error: ${err.message}`, err);
        }
      }
      const blob = new Blob([bytesOrBuffer], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = fileName;
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 6000);
      return false;
    }

    $('btn-log-download').addEventListener('click', () => {
      const fileName = `vynara-pro-diagnostic-${Date.now()}.txt`;
      const encoded = new TextEncoder().encode(buildDiagnosticReportText());
      const handled = saveBytesSmart(fileName, 'text/plain;charset=utf-8', encoded.buffer);
      if (!handled) toast('Diagnostic log saved as .txt', 'ok', 2000);
    });

    window.addEventListener('error', (e) => addLog('ERR', `Uncaught Error: ${e.message}`, `${e.filename}:${e.lineno}:${e.colno}\n${e.error?.stack || ''}`));
    window.addEventListener('unhandledrejection', (e) => addLog('ERR', `Unhandled Promise Rejection: ${e.reason?.message || e.reason}`, e.reason?.stack || String(e.reason)));
    window.addEventListener('online', () => addLog('NET', 'Device network came ONLINE.'));
    window.addEventListener('offline', () => addLog('ERR', 'Device network went OFFLINE.', null, 'Check Wi-Fi / mobile data.'));

    const origConsoleError = console.error.bind(console);
    const origConsoleWarn = console.warn.bind(console);
    console.error = (...args) => { origConsoleError(...args); addLog('ERR', `console.error: ${args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ')}`); };
    console.warn = (...args) => { origConsoleWarn(...args); addLog('WARN', `console.warn: ${args.map((a) => String(a)).join(' ')}`); };

    function diagnoseHttpError(status, message, modelId = '') {
      if (status === 0 || /failed to fetch|networkerror|load failed/i.test(message)) return 'Could not reach generativelanguage.googleapis.com. Check internet, VPN, DNS, or ad-blocker.';
      if (status === 400 && /api[\s_-]?key/i.test(message)) return 'API key looks invalid. Re-paste your Google AI Studio key in Settings.';
      if (status === 400 && /thinking/i.test(message)) return 'Thinking level not supported on this model — engine will auto-step down or omit thinkingConfig.';
      if (status === 400 && /maxoutputtokens|max_output_tokens|output.*token|exceeds/i.test(message)) return 'Output length exceeded model limit — engine will auto-downgrade maxOutputTokens and retry.';
      if (status === 400 && /temperature/i.test(message)) return 'Model ignores/rejects temperature — engine will omit temperature and retry.';
      if (status === 400) return 'Payload rejected by model (check image/systemInstruction/model compatibility).';
      if (status === 401 || status === 403) return 'API key rejected or restricted (wrong permissions/referrer or revoked key).';
      if (status === 404) return `Model "${modelId || getActiveModelId()}" not found for this key — will switch to Backup Fallback Model.`;
      if (status === 429) return 'Rate limit / quota hit — rotating to next API key + backoff retry.';
      if (status === 500 || status === 502 || status === 503) return 'Google server temporary overload — key is STILL HEALTHY! Engine will retry across keys & try fallback model.';
      return '';
    }

    async function runApiHealthPing() {
      const conn = navigator.connection ? `${navigator.connection.effectiveType || '?'} / rtt=${navigator.connection.rtt ?? '?'}ms` : 'unknown';
      addLog('NET', `Running API Health Ping… (online=${navigator.onLine}, net=${conn})`);
      if (!navigator.onLine) { addLog('ERR', 'Browser reports OFFLINE.', null, 'Reconnect Wi-Fi or mobile data.'); return; }
      if (settings.keys.length === 0) { addLog('WARN', 'No API keys configured yet.', null, 'Add at least one key in Settings.'); return; }
      normalizeKeyIndex();
      const idx = settings.activeKeyIndex;
      const keyObj = settings.keys[idx];
      const modelId = getActiveModelId();
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}?key=${encodeURIComponent(keyObj.key)}`;
      addLog('NET', `GET model check → ${url.replace(/key=[^&]+/, `key=${maskKey(keyObj.key)}`)}`);
      const t0 = performance.now();
      const ac = new AbortController();
      const tm = setTimeout(() => ac.abort('timeout'), 15000);
      try {
        const res = await fetch(url, { signal: ac.signal });
        clearTimeout(tm);
        const ms = Math.round(performance.now() - t0);
        const parsed = await res.json().catch(() => null);
        if (!res.ok) {
          const msg = parsed?.error?.message || `HTTP ${res.status} ${res.statusText}`;
          addLog('ERR', `Ping FAILED: HTTP ${res.status} (${ms}ms) — ${msg}`, parsed, diagnoseHttpError(res.status, msg, modelId));
          toast(`Ping failed: HTTP ${res.status}`, 'err');
        } else {
          addLog('NET', `Ping OK! HTTP 200 in ${ms}ms · "${parsed?.displayName || modelId}" · outputTokenLimit=${parsed?.outputTokenLimit || '?'}`, parsed);
          toast(`API Ping OK (${ms}ms)`, 'ok');
        }
      } catch (err) {
        clearTimeout(tm);
        const ms = Math.round(performance.now() - t0);
        addLog('ERR', ac.signal.aborted ? `Ping TIMED OUT after ${ms}ms` : `Ping Network Error (${ms}ms): ${err.message}`, err, diagnoseHttpError(0, err.message));
        toast(ac.signal.aborted ? 'Ping timed out (15s)' : `Ping error: ${err.message}`, 'err');
      }
    }
    $('btn-log-ping').addEventListener('click', runApiHealthPing);

    // ---------------------------------------------------------
    // DOM Refs & Runtime Build Session
    // ---------------------------------------------------------
    const viewportEl = $('viewport');
    const statusPill = $('status-pill');
    const statusText = $('status-text');
    const emptyHint = $('empty-hint');
    const emptyKeyCta = $('empty-key-cta');
    const emptyChips = $('empty-chips');
    const hudBar = $('hud-bar');
    const hudStepTitle = $('hud-step-title');
    const hudMeta = $('hud-meta');
    const hudResumeBtn = $('btn-hud-resume');
    const miniStream = $('mini-stream');
    const promptInput = $('prompt-input');
    const fileInput = $('file-input');
    const imgPreviewChip = $('img-preview-chip');
    const imgPreviewEl = $('img-preview-el');
    const imgPreviewMeta = $('img-preview-meta');
    const btnSend = $('btn-send');
    const sendIcon = $('send-icon');
    const stopIcon = $('stop-icon');
    const badgeCode = $('badge-code');
    const badgeSettings = $('badge-settings');
    const stepListEl = $('step-list');
    const codeEditorEl = $('code-editor');
    const btnAutofix = $('btn-autofix');
    const btnResumeCode = $('btn-resume-code');

    let refImage = null;
    let buildMode = 'new';
    let isBuilding = false;
    let isReplaying = false;
    let abortCtrl = null;
    let lastUserPrompt = '';
    let executedSteps = [];
    let rawStreamText = '';
    let procState = {};
    let userMovedCamera = false;
    let lastFailedStep = null;
    let wireframeEnabled = false;
    let gridVisible = true;
    let activeAnimations = [];
    let streamUiRaf = 0;
    let buildSession = null;

    function canResumeBuild() {
      return !!(buildSession && !buildSession.finished && (executedSteps.length > 0 || buildSession.originalPrompt));
    }

    function updateResumeButtons() {
      const show = !isBuilding && canResumeBuild();
      hudResumeBtn.classList.toggle('show', show);
      btnResumeCode.style.display = show ? 'inline-flex' : 'none';
      $('btn-log-resume').style.display = show ? 'inline-flex' : 'none';
    }

    // ---------------------------------------------------------
    // Toast & Status Helpers
    // ---------------------------------------------------------
    function toast(msg, type = 'info', duration = 3000) {
      const wrap = $('toast-wrap');
      const el = document.createElement('div');
      el.className = `toast ${type}`;
      el.textContent = msg;
      wrap.appendChild(el);
      setTimeout(() => {
        el.style.transition = 'opacity 0.25s, transform 0.25s';
        el.style.opacity = '0';
        el.style.transform = 'translateY(-6px)';
        setTimeout(() => el.remove(), 260);
      }, duration);
    }

    function setStatus(text, kind = 'ok') {
      statusText.textContent = text;
      statusPill.className = `status-pill ${kind === 'ok' ? '' : kind}`;
    }

    // ---------------------------------------------------------
    // Three.js Studio Viewer Setup
    // ---------------------------------------------------------
    const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || window.innerWidth < 768;

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    viewportEl.appendChild(renderer.domElement);

    try {
      const gl = renderer.getContext();
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      const gpu = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      addLog('SYS', 'Vynara Pro booted · WebGL ready', {
        gpu,
        pixelRatio: renderer.getPixelRatio(),
        mobile: isMobile,
        origin: location.origin,
        online: navigator.onLine
      });
      if (/swiftshader|llvmpipe|software/i.test(String(gpu || ''))) {
        addLog('WARN', `Software WebGL renderer detected (${gpu}).`, null, 'Update Android System WebView from Google Play for hardware GPU acceleration.');
      }
    } catch {}

    function applyGpuMode(lowEnd) {
      const maxPr = lowEnd ? 1.5 : 2.0;
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxPr));
      renderer.shadowMap.enabled = !lowEnd;
      if (typeof keyLight !== 'undefined') keyLight.castShadow = !lowEnd;
      if (typeof resizeRenderer === 'function') resizeRenderer();
    }

    renderer.domElement.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      addLog('ERR', 'WebGL context lost!', null, 'Close heavy background tabs or reload.');
      toast('WebGL context lost — reload if screen stays blank.', 'err', 5000);
    });
    renderer.domElement.addEventListener('webglcontextrestored', () => {
      addLog('SYS', 'WebGL context restored.');
    });

    const scene = new THREE.Scene();

    const pmrem = new THREE.PMREMGenerator(renderer);
    const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
    scene.environment = envRT.texture;
    pmrem.dispose();

    const camera = new THREE.PerspectiveCamera(44, 1, 0.05, 500);
    camera.position.set(6, 4.5, 7.5);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.maxDistance = 120;
    controls.minDistance = 0.4;
    controls.maxPolarAngle = Math.PI * 0.495;
    controls.target.set(0, 1.2, 0);
    controls.update();

    controls.addEventListener('start', () => {
      userMovedCamera = true;
      camLerpGoal = null;
    });

    const hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 0.9);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
    keyLight.position.set(8, 14, 9);
    keyLight.castShadow = true;
    const shadowRes = isMobile ? 1024 : 2048;
    keyLight.shadow.mapSize.set(shadowRes, shadowRes);
    keyLight.shadow.camera.near = 0.5;
    keyLight.shadow.camera.far = 60;
    const d = 14;
    keyLight.shadow.camera.left = -d;
    keyLight.shadow.camera.right = d;
    keyLight.shadow.camera.top = d;
    keyLight.shadow.camera.bottom = -d;
    keyLight.shadow.bias = -0.0004;
    keyLight.shadow.normalBias = 0.025;
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x7dd3fc, 0.9);
    rimLight.position.set(-9, 7, -8);
    scene.add(rimLight);

    const floorMat = new THREE.ShadowMaterial({ opacity: 0.34 });
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(160, 160), floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    scene.add(floor);

    let gridHelper = new THREE.GridHelper(32, 32, 0x38bdf8, 0x1e293b);
    gridHelper.material.transparent = true;
    gridHelper.material.opacity = 0.35;
    scene.add(gridHelper);

    const buildRoot = new THREE.Group();
    buildRoot.name = 'VynaraPro_GeneratedModel';
    scene.add(buildRoot);

    function applyEnvironmentPreset(preset) {
      scene.remove(gridHelper);
      gridHelper.geometry.dispose();
      gridHelper.material.dispose();

      if (preset === 'daylight') {
        scene.background = new THREE.Color(0xdde6f0);
        scene.fog = new THREE.Fog(0xdde6f0, 28, 95);
        hemiLight.color.setHex(0xffffff); hemiLight.groundColor.setHex(0x8899aa); hemiLight.intensity = 1.1;
        keyLight.color.setHex(0xfffbeb); keyLight.intensity = 2.4;
        rimLight.color.setHex(0x93c5fd); rimLight.intensity = 0.6;
        floorMat.opacity = 0.22;
        gridHelper = new THREE.GridHelper(32, 32, 0x64748b, 0x94a3b8); gridHelper.material.opacity = 0.32;
      } else if (preset === 'sunset') {
        scene.background = new THREE.Color(0x1f1726);
        scene.fog = new THREE.Fog(0x1f1726, 24, 90);
        hemiLight.color.setHex(0xfed7aa); hemiLight.groundColor.setHex(0x3b1d36); hemiLight.intensity = 0.95;
        keyLight.color.setHex(0xfdba74); keyLight.intensity = 2.7;
        rimLight.color.setHex(0x818cf8); rimLight.intensity = 1.1;
        floorMat.opacity = 0.38;
        gridHelper = new THREE.GridHelper(32, 32, 0xfb923c, 0x3b2a4a); gridHelper.material.opacity = 0.34;
      } else if (preset === 'blueprint') {
        scene.background = new THREE.Color(0x0b2545);
        scene.fog = new THREE.Fog(0x0b2545, 28, 100);
        hemiLight.color.setHex(0xe0f2fe); hemiLight.groundColor.setHex(0x0a1c36); hemiLight.intensity = 1.0;
        keyLight.color.setHex(0xf8fafc); keyLight.intensity = 2.0;
        rimLight.color.setHex(0x38bdf8); rimLight.intensity = 1.25;
        floorMat.opacity = 0.26;
        gridHelper = new THREE.GridHelper(32, 32, 0x7dd3fc, 0x1d4e89); gridHelper.material.opacity = 0.45;
      } else {
        scene.background = new THREE.Color(0x0a0e16);
        scene.fog = new THREE.Fog(0x0a0e16, 26, 95);
        hemiLight.color.setHex(0xdbeafe); hemiLight.groundColor.setHex(0x1e293b); hemiLight.intensity = 0.9;
        keyLight.color.setHex(0xffffff); keyLight.intensity = 2.25;
        rimLight.color.setHex(0x7dd3fc); rimLight.intensity = 0.9;
        floorMat.opacity = 0.36;
        gridHelper = new THREE.GridHelper(32, 32, 0x38bdf8, 0x1e293b); gridHelper.material.opacity = 0.32;
      }

      gridHelper.material.transparent = true;
      gridHelper.visible = gridVisible;
      scene.add(gridHelper);
    }

    applyEnvironmentPreset(settings.envPreset);

    let camLerpGoal = null;
    function frameObject(obj, immediate = false) {
      const box = new THREE.Box3().setFromObject(obj);
      if (box.isEmpty()) {
        if (immediate) {
          camera.position.set(6, 4.5, 7.5);
          controls.target.set(0, 1.2, 0);
          controls.update();
        }
        return;
      }
      const size = new THREE.Vector3(), center = new THREE.Vector3();
      box.getSize(size); box.getCenter(center);
      if (!isFinite(size.x) || !isFinite(center.y)) return;
      const maxDim = Math.max(size.x, size.y, size.z, 1.2);
      const dist = (maxDim / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2))) * 1.55;
      const dir = camera.position.clone().sub(controls.target);
      if (dir.lengthSq() < 0.001) dir.set(0.7, 0.5, 0.85);
      dir.normalize();
      const nextPos = center.clone().addScaledVector(dir, THREE.MathUtils.clamp(dist, 2.2, 85));
      nextPos.y = Math.max(nextPos.y, center.y + maxDim * 0.16, 0.8);
      if (immediate) {
        camera.position.copy(nextPos);
        controls.target.copy(center);
        controls.update();
        camLerpGoal = null;
      } else {
        camLerpGoal = { pos: nextPos, target: center };
      }
    }

    function easeOutBack(t) { const c1 = 1.45, c3 = c1 + 1; return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2); }
    function easeOutCubic(t) { return 1 - Math.pow(1 - t, 3); }

    function snapAllAnimations() {
      for (const a of activeAnimations) {
        a.obj.scale.copy(a.targetScale);
        a.obj.position.copy(a.targetPos);
        a.obj.visible = true;
      }
      activeAnimations.length = 0;
    }

    function scheduleSpawnAnimations(newLeafObjects, stepDurationMs = 380) {
      const mode = settings.animStyle;
      if (mode === 'none' || newLeafObjects.length === 0) return;
      const now = performance.now(), count = newLeafObjects.length;
      const stagger = count > 1 ? Math.min(Math.max(stepDurationMs * 0.85, 120), 650) / count : 0;
      for (let i = 0; i < count; i++) {
        const obj = newLeafObjects[i];
        if (!obj.userData._vynaraBaseScale) {
          obj.userData._vynaraBaseScale = obj.scale.clone();
          obj.userData._vynaraBasePos = obj.position.clone();
        }
        const targetScale = obj.userData._vynaraBaseScale.clone();
        const targetPos = obj.userData._vynaraBasePos.clone();
        if (mode === 'drop') {
          obj.position.set(targetPos.x, targetPos.y + 1.8, targetPos.z);
          obj.scale.set(targetScale.x * 0.85, targetScale.y * 0.85, targetScale.z * 0.85);
        } else if (mode === 'rise') {
          obj.position.set(targetPos.x, targetPos.y - 0.8, targetPos.z);
          obj.scale.setScalar(0.001);
        } else {
          obj.scale.set(targetScale.x * 0.001, targetScale.y * 0.001, targetScale.z * 0.001);
        }
        obj.visible = false;
        activeAnimations.push({ obj, mode, targetScale, targetPos, startTime: now + i * stagger, duration: 360 });
      }
    }

    function resizeRenderer() {
      const w = viewportEl.clientWidth, h = viewportEl.clientHeight;
      if (w <= 0 || h <= 0) return;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
    }
    new ResizeObserver(resizeRenderer).observe(viewportEl);
    window.addEventListener('resize', resizeRenderer);
    resizeRenderer();

    let lastFrameTime = performance.now();
    function animate(now) {
      requestAnimationFrame(animate);
      const dt = Math.min((now - lastFrameTime) / 1000, 0.05);
      lastFrameTime = now;
      if (activeAnimations.length > 0) {
        const remaining = [];
        for (const a of activeAnimations) {
          if (now < a.startTime) { remaining.push(a); continue; }
          a.obj.visible = true;
          const t = Math.min((now - a.startTime) / a.duration, 1);
          if (a.mode === 'drop') {
            const e = easeOutCubic(t);
            a.obj.position.y = THREE.MathUtils.lerp(a.targetPos.y + 1.8, a.targetPos.y, e);
            const s = THREE.MathUtils.lerp(0.85, 1, e);
            a.obj.scale.set(a.targetScale.x * s, a.targetScale.y * s, a.targetScale.z * s);
          } else if (a.mode === 'rise') {
            const e = easeOutCubic(t);
            a.obj.position.y = THREE.MathUtils.lerp(a.targetPos.y - 0.8, a.targetPos.y, e);
            const s = Math.max(0.001, e);
            a.obj.scale.set(a.targetScale.x * s, a.targetScale.y * s, a.targetScale.z * s);
          } else {
            const e = Math.max(0.001, easeOutBack(t));
            a.obj.scale.set(a.targetScale.x * e, a.targetScale.y * e, a.targetScale.z * e);
          }
          if (t < 1) remaining.push(a);
          else { a.obj.scale.copy(a.targetScale); a.obj.position.copy(a.targetPos); }
        }
        activeAnimations = remaining;
      }
      if (camLerpGoal && !userMovedCamera) {
        const k = 1 - Math.exp(-3.8 * dt);
        camera.position.lerp(camLerpGoal.pos, k);
        controls.target.lerp(camLerpGoal.target, k);
        if (camera.position.distanceTo(camLerpGoal.pos) < 0.04) camLerpGoal = null;
      }
      controls.update();
      renderer.render(scene, camera);
    }
    requestAnimationFrame(animate);

    // ---------------------------------------------------------
    // Scene Memory Cleanup & State Introspection
    // ---------------------------------------------------------
    function disposeObjectTree(group) {
      const dg = new Set(), dm = new Set(), dt = new Set();
      group.traverse((obj) => {
        if (obj.geometry && !dg.has(obj.geometry)) { dg.add(obj.geometry); obj.geometry.dispose(); }
        if (obj.material) {
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const m of mats) {
            if (!m || dm.has(m)) continue;
            dm.add(m);
            for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'bumpMap', 'emissiveMap', 'alphaMap', 'aoMap']) {
              if (m[key] && !dt.has(m[key])) { dt.add(m[key]); m[key].dispose?.(); }
            }
            m.dispose?.();
          }
        }
      });
      while (group.children.length > 0) group.remove(group.children[0]);
    }

    function clearSceneRoot() {
      activeAnimations.length = 0;
      disposeObjectTree(buildRoot);
      procState = {};
      updateSceneMetrics();
    }

    function clearAllBuild() {
      abortBuild();
      clearSceneRoot();
      executedSteps = [];
      rawStreamText = '';
      lastFailedStep = null;
      buildSession = null;
      codeEditorEl.value = '';
      miniStream.textContent = '';
      hudBar.classList.remove('show', 'streaming', 'err', 'warn');
      miniStream.classList.remove('show');
      btnAutofix.style.display = 'none';
      badgeCode.className = 'nav-badge';
      renderStepList();
      updateSceneMetrics();
      updateEmptyState();
      updateResumeButtons();
      setStatus('Cleared', 'ok');
      addLog('SYS', 'Scene cleared.');
    }

    function inspectStateSummary(st) {
      const lines = [];
      for (const k of Object.keys(st || {}).slice(0, 60)) {
        const v = st[k];
        if (v === null) lines.push(`state.${k} = null`);
        else if (typeof v === 'function') lines.push(`state.${k}: Function`);
        else if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') lines.push(`state.${k} = ${JSON.stringify(v).slice(0, 60)}`);
        else if (Array.isArray(v)) lines.push(`state.${k}: Array(${v.length})`);
        else if (v.isVector3) lines.push(`state.${k}: Vector3(${v.x.toFixed(2)}, ${v.y.toFixed(2)}, ${v.z.toFixed(2)})`);
        else if (v.isMaterial) lines.push(`state.${k}: ${v.type}`);
        else if (v.isCurve || v.getPointAt) lines.push(`state.${k}: Curve`);
        else if (v.isObject3D) lines.push(`state.${k}: ${v.type}("${v.name || ''}")`);
        else if (typeof v === 'object') lines.push(`state.${k}: { ${Object.keys(v).slice(0, 20).join(', ')} }`);
        else lines.push(`state.${k}: ${typeof v}`);
      }
      return lines.join('\n') || '(state is empty)';
    }

    function computeSceneStats() {
      let meshes = 0, tris = 0;
      const mats = new Set();
      buildRoot.traverse((obj) => {
        if (obj.isMesh || obj.isInstancedMesh) {
          meshes++;
          const g = obj.geometry;
          if (g) {
            const count = obj.isInstancedMesh ? obj.count : 1;
            const single = g.index ? g.index.count / 3 : (g.attributes.position ? g.attributes.position.count / 3 : 0);
            tris += Math.round(single * count);
          }
          if (obj.material) (Array.isArray(obj.material) ? obj.material : [obj.material]).forEach((m) => m && mats.add(m));
        }
      });
      return { meshes, tris, mats: mats.size };
    }

    function getSceneBoxSummary() {
      const box = computeBaseBoundingBox();
      if (box.isEmpty()) return 'empty (no meshes yet)';
      const sz = new THREE.Vector3(), mn = box.min, mx = box.max;
      box.getSize(sz);
      return `min=(${mn.x.toFixed(2)}, ${mn.y.toFixed(2)}, ${mn.z.toFixed(2)}), max=(${mx.x.toFixed(2)}, ${mx.y.toFixed(2)}, ${mx.z.toFixed(2)}), size=(${sz.x.toFixed(2)}×${sz.y.toFixed(2)}×${sz.z.toFixed(2)})`;
    }

    function applyWireframeToScene(enabled) {
      buildRoot.traverse((obj) => {
        if (obj.isMesh && obj.material) {
          (Array.isArray(obj.material) ? obj.material : [obj.material]).forEach((m) => { if ('wireframe' in m) m.wireframe = enabled; });
        }
      });
    }

    function updateSceneMetrics() {
      const s = computeSceneStats();
      $('stat-steps').textContent = executedSteps.length;
      $('stat-meshes').textContent = s.meshes;
      $('stat-tris').textContent = s.tris >= 1000 ? `${(s.tris / 1000).toFixed(1)}k` : String(s.tris);
      $('stat-mats').textContent = s.mats;
      hudMeta.textContent = `${executedSteps.length} steps · ${s.meshes} meshes · ${s.tris >= 1000 ? (s.tris / 1000).toFixed(1) + 'k' : s.tris} tris`;

      const hasModel = s.meshes > 0;
      $('btn-export-top').disabled = !hasModel;
      $('btn-export-glb').disabled = !hasModel;
      $('btn-clear-scene').disabled = !hasModel && executedSteps.length === 0;
      $('btn-replay-rail').disabled = executedSteps.length === 0 || isBuilding;
      $('btn-replay-code').disabled = executedSteps.length === 0 || isBuilding;
      $('btn-copy-code').disabled = !rawStreamText && executedSteps.length === 0;
      updateResumeButtons();
    }

    function updateEmptyState() {
      const hasContent = buildRoot.children.length > 0 || isBuilding;
      emptyHint.classList.toggle('hidden', hasContent);
      const hasKeys = settings.keys.length > 0;
      emptyKeyCta.style.display = hasKeys ? 'none' : 'block';
      emptyChips.style.display = hasKeys ? 'flex' : 'none';
      badgeSettings.className = hasKeys ? 'nav-badge' : 'nav-badge show';
    }

    // ---------------------------------------------------------
    // GLB Binary Export
    // ---------------------------------------------------------
    function exportGLB() {
      const stats = computeSceneStats();
      if (stats.meshes === 0) { toast('Nothing built yet to export.', 'warn'); return; }
      snapAllAnimations();
      buildRoot.updateMatrixWorld(true);
      const prevWire = wireframeEnabled;
      if (prevWire) applyWireframeToScene(false);
      const t0 = performance.now();
      setStatus('Exporting GLB…', 'busy');
      addLog('PROC', `Starting GLB export (${stats.meshes} meshes, ${stats.tris} tris)…`);

      new GLTFExporter().parse(
        buildRoot,
        (result) => {
          if (prevWire) applyWireframeToScene(true);
          if (!(result instanceof ArrayBuffer)) {
            addLog('ERR', 'GLTFExporter returned non-binary result.');
            toast('GLB export returned unexpected format.', 'err');
            setStatus('Export Failed', 'err');
            return;
          }
          const slug = (lastUserPrompt || 'model').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 36) || 'model';
          const fileName = `${slug}-vynarapro.glb`;
          const handled = saveBytesSmart(fileName, 'model/gltf-binary', result);
          addLog('PROC', `GLB exported: ${fileName} (${fmtBytes(result.byteLength)}) in ${Math.round(performance.now() - t0)}ms.`);
          if (!handled) toast(`Exported ${fileName} (${fmtBytes(result.byteLength)})`, 'ok', 3600);
          setStatus('Ready', 'ok');
        },
        (err) => {
          if (prevWire) applyWireframeToScene(true);
          addLog('ERR', `GLB export failed: ${err?.message || err}`, err);
          toast(`GLB export failed: ${err?.message || err}`, 'err', 4000);
          setStatus('Export Error', 'err');
        },
        { binary: true, onlyVisible: true }
      );
    }

    // ---------------------------------------------------------
    // Reference Image Preprocessor
    // ---------------------------------------------------------
    async function processReferenceImage(file) {
      if (!file || !file.type.startsWith('image/')) { toast('Please select a valid image file.', 'warn'); return; }
      const maxSize = Number(settings.imgMaxSize) || 1024;
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = dataUrl;
      });
      let w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
      const scale = Math.min(1, maxSize / Math.max(w, h));
      w = Math.max(1, Math.round(w * scale));
      h = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const mimeType = file.type === 'image/png' && w * h < 450000 ? 'image/png' : 'image/jpeg';
      const outUrl = canvas.toDataURL(mimeType, 0.86);
      const base64 = outUrl.split(',')[1];
      refImage = { mimeType, data: base64, name: file.name || 'reference', width: w, height: h, dataUrl: outUrl };
      imgPreviewEl.src = outUrl;
      imgPreviewMeta.textContent = `${w}×${h}px`;
      imgPreviewChip.classList.add('show');
      addLog('SYS', `Reference image attached: ${refImage.name} (${w}×${h}px, ${mimeType}, ${fmtBytes(base64.length)} b64)`);
      toast('Reference image attached', 'ok', 2000);
    }

    function clearReferenceImage() {
      refImage = null;
      fileInput.value = '';
      imgPreviewChip.classList.remove('show');
      imgPreviewEl.removeAttribute('src');
    }

    // ---------------------------------------------------------
    // Multi-Key Cycling Helpers (Never falsely flags healthy keys on 503!)
    // ---------------------------------------------------------
    function normalizeKeyIndex() {
      if (settings.keys.length === 0) settings.activeKeyIndex = 0;
      else settings.activeKeyIndex = ((settings.activeKeyIndex % settings.keys.length) + settings.keys.length) % settings.keys.length;
    }

    function pickKeyCandidateOrder(advanceRing = true) {
      normalizeKeyIndex();
      const n = settings.keys.length;
      if (n === 0) return [];
      const startIdx = settings.activeKeyIndex;
      const order = [];
      if (settings.rotationMode === 'manual') {
        order.push(startIdx);
      } else {
        for (let i = 0; i < n; i++) order.push((startIdx + i) % n);
        if (advanceRing && settings.rotationMode === 'round-robin' && n > 1) {
          settings.activeKeyIndex = (startIdx + 1) % n;
          saveSettings();
        }
      }
      return order;
    }

    function markKeyResult(idx, status, errMsg = '') {
      const k = settings.keys[idx];
      if (!k) return;
      k.uses = (k.uses || 0) + 1;
      if (status) k.status = status;
      k.lastError = errMsg.slice(0, 140);
      saveSettings();
      renderKeyList();
    }

    // ---------------------------------------------------------
    // Gemini API: Live Model Fetcher
    // ---------------------------------------------------------
    async function fetchLiveModels(silent = false) {
      if (settings.keys.length === 0) { if (!silent) toast('Add at least one Gemini API key first.', 'warn'); return; }
      const icon = $('fetch-models-icon'), btn = $('btn-fetch-models');
      icon.classList.add('spin'); btn.disabled = true; setStatus('Fetching models…', 'busy');
      addLog('NET', 'Fetching live Gemini models from /v1beta/models…');
      const order = pickKeyCandidateOrder();
      let lastErr = null;
      try {
        for (let attempt = 0; attempt < order.length; attempt++) {
          const idx = order[attempt], keyObj = settings.keys[idx], t0 = performance.now();
          try {
            const collected = [];
            let pageToken = '';
            for (let page = 0; page < 8; page++) {
              const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}&key=${encodeURIComponent(keyObj.key)}`;
              const res = await fetch(url);
              if (!res.ok) {
                const body = await res.json().catch(() => ({}));
                const err = new Error(body?.error?.message || `HTTP ${res.status}`);
                err.httpStatus = res.status; err.rawBody = body; throw err;
              }
              const data = await res.json();
              if (Array.isArray(data.models)) {
                for (const m of data.models) {
                  if (Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent')) {
                    const id = String(m.name || '').replace(/^models\//, '');
                    if (!id) continue;
                    collected.push({
                      id,
                      displayName: m.displayName || id,
                      description: m.description || '',
                      outputTokenLimit: m.outputTokenLimit || 0
                    });
                  }
                }
              }
              if (data.nextPageToken) pageToken = data.nextPageToken; else break;
            }
            markKeyResult(idx, 'ok', '');
            settings.models = collected;
            const visible = getFilteredModels();
            if (visible.length > 0 && !visible.some((m) => m.id === settings.selectedModel)) {
              settings.selectedModel = visible[0].id;
            }
            saveSettings();
            renderModelSelect();
            $('models-meta').textContent = `Synced ${collected.length} live models via Key #${idx + 1}.`;
            addLog('NET', `Synced ${collected.length} live models in ${Math.round(performance.now() - t0)}ms via Key #${idx + 1}.`, collected.slice(0, 15).map((m) => `${m.id} (out=${m.outputTokenLimit})`));
            toast(`Loaded ${collected.length} live Gemini models`, 'ok');
            setStatus('Ready', 'ok');
            return;
          } catch (err) {
            lastErr = err;
            if (err.httpStatus === 401 || err.httpStatus === 403 || (err.httpStatus === 400 && /key/i.test(err.message))) markKeyResult(idx, 'bad', err.message);
            else if (err.httpStatus === 429) markKeyResult(idx, 'limited', err.message);
            addLog('ERR', `Model fetch failed on Key #${idx + 1}: ${err.message}`, err.rawBody || err, diagnoseHttpError(err.httpStatus || 0, err.message));
            if (attempt === order.length - 1) break;
          }
        }
        throw lastErr || new Error('Unable to fetch models');
      } catch (err) {
        $('models-meta').textContent = `Sync failed: ${err.message}`;
        toast(`Model fetch failed: ${err.message}`, 'err', 4200);
        setStatus('Sync Failed', 'err');
      } finally {
        icon.classList.remove('spin'); btn.disabled = false;
      }
    }

    function getFilteredModels() {
      const all = settings.models || [];
      const excludeRe = /(embedding|imagen|veo|lyria|aqa|tts|audio|live|translate|robotics|bisheng|computer-use|nano-banana|gemma-3n|learnlm)/i;
      const list = settings.showAllModels ? [...all] : all.filter((m) => !excludeRe.test(m.id));
      list.sort((a, b) => {
        const score = (id) => {
          let s = 0;
          const ver = id.match(/gemini-(\d+(?:\.\d+)?)/i);
          if (ver) s += parseFloat(ver[1]) * 100;
          if (/hydrogen/i.test(id)) s += 28;
          if (/helium/i.test(id)) s += 24;
          if (/pro/i.test(id)) s += 20;
          if (/flash/i.test(id)) s += 16;
          if (/lite/i.test(id)) s -= 8;
          if (/exp|001/i.test(id)) s -= 5;
          return s;
        };
        return score(b.id) - score(a.id);
      });
      return list;
    }

    // ---------------------------------------------------------
    // System Prompt — Pure On-The-Fly Procedural Three.js Contract
    // ---------------------------------------------------------
    const SYSTEM_INSTRUCTION = `You are Vynara Pro, a procedural 3D engineer writing concise, high-craft Three.js (r170) code.

STRICT OUTPUT PROTOCOL:
Emit ONLY sequential executable JavaScript step blocks — NO prose outside blocks:
// @step: Short Part Name
...valid async JavaScript code...
// @end
After your VERY LAST step closes with // @end, output a single final line:
// @complete

CRITICAL SCOPE RULE:
Every step runs in its OWN isolated AsyncFunction scope!
- Globals provided: THREE, root (THREE.Group), state (shared persistent object), helpers.
- ALWAYS store EVERY shared variable, curve, helper function, dimension, and material on state (e.g. state.trunkCurve = ..., state.mats.bark = ..., state.addBranch = (...) => ...).
- NEVER reference bare const/let variables declared in an earlier step!

COMPACTNESS & CRAFTSMANSHIP:
- Keep code clean, modular, and concise (~1-5KB per step, 5-10 logical steps total; avoid bloated huge comments or repetitive hardcoded dumps).
- helpers.add(obj, parent = root) adds obj to parent and returns obj (root.add(obj) also works automatically).
- helpers.RoundedBoxGeometry is available for beveled boxes.
- helpers.makeTexture(w, h, drawFn, { repeat:[1,1], isColor:true }) creates a configured CanvasTexture (use 128-256px textures for crisp mobile performance).
- Ground model cleanly at y = 0, front facing +Z, hero size ~2 to 7 units.
- Use rich geometry beyond boxes: LatheGeometry (x >= 0), TubeGeometry + CatmullRomCurve3, ExtrudeGeometry + Shape, RoundedBoxGeometry, InstancedMesh (for repeated foliage/bolts/slats), custom curved BufferGeometry.
- Use PBR materials: MeshStandardMaterial / MeshPhysicalMaterial with procedural albedo, bump, and roughness CanvasTextures.
- FORBIDDEN: NO import/export, NO ShaderMaterial, NO external URLs/TextureLoader, NO TextGeometry, NO camera/lights/scene/renderer/requestAnimationFrame.
- Keep mobile WebGL smooth (radialSegments 12-28, total tris ~2k-70k).
- When a reference image is provided, study its silhouette, proportions, colors, materials, symmetry, and fine details carefully and reconstruct faithfully in 3D.
- On CONTINUATION or AUTO-FIX turns: DO NOT repeat already-executed steps and DO NOT emit // @clear unless explicitly told. Start immediately from the next missing/broken step reusing existing state.* properties, and finish with // @complete.`;

    // ---------------------------------------------------------
    // Procedural Step Parser & Execution Sandbox
    // ---------------------------------------------------------
    function sanitizeStepCode(code) {
      return code
        .replace(/^\s*```[a-zA-Z0-9]*\s*$/gm, '')
        .replace(/^\s*\/\/\s*@complete\s*$/gm, '')
        .replace(/^\s*import\s+.*?;?\s*$/gm, '// [import stripped]')
        .replace(/^\s*export\s+(default\s+)?/gm, '')
        .trim();
    }

    function parseCompleteStepsFromBuffer(text, startCursor = 0) {
      const normalized = text.replace(/\r\n/g, '\n');
      const slice = normalized.slice(startCursor);
      const stepRe = /\/\/\s*@step:\s*([^\n]+)\n([\s\S]*?)^\s*\/\/\s*@end\s*$/gm;
      const found = [];
      let lastIndex = 0;
      let match;
      while ((match = stepRe.exec(slice)) !== null) {
        found.push({ title: match[1].trim() || `Step ${found.length + 1}`, code: sanitizeStepCode(match[2]) });
        lastIndex = match.index + match[0].length;
      }
      return { steps: found, newCursor: startCursor + lastIndex, normalized };
    }

    function peekIncompleteStepTitle(normalized, cursor) {
      const m = normalized.slice(cursor).match(/\/\/\s*@step:\s*([^\n]+)/);
      return m ? m[1].trim() : '';
    }

    function parseTrailingFallbackStep(normalized, cursor) {
      const rem = normalized.slice(cursor).replace(/^\s*```[a-zA-Z0-9]*\s*$/gm, '').replace(/^\s*\/\/\s*@complete\s*$/gm, '').trim();
      if (!rem) return null;
      const headerMatch = rem.match(/\/\/\s*@step:\s*([^\n]+)\n([\s\S]*)$/);
      if (headerMatch) {
        const cleaned = sanitizeStepCode(headerMatch[2].replace(/^\s*\/\/\s*@end\s*$/gm, ''));
        if (cleaned.length > 10) return { title: headerMatch[1].trim(), code: cleaned };
      } else if (/(THREE\.|root\.add|helpers\.add|state\.)/.test(rem)) {
        return { title: 'Final Procedural Assembly', code: sanitizeStepCode(rem) };
      }
      return null;
    }

    function makeRuntimeHelpers() {
      return {
        RoundedBoxGeometry,
        add(obj, parent = buildRoot) { if (obj && obj.isObject3D && parent && typeof parent.add === 'function') parent.add(obj); return obj; },
        place(obj, parent = buildRoot) { return this.add(obj, parent); },
        makeTexture(w, h, drawFn, opts = {}) {
          const width = Math.min(Math.max(16, Math.round(w || 256)), 1024);
          const height = Math.min(Math.max(16, Math.round(h || 256)), 1024);
          const canvas = document.createElement('canvas');
          canvas.width = width; canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (typeof drawFn === 'function') drawFn(ctx, width, height);
          const tex = new THREE.CanvasTexture(canvas);
          tex.wrapS = THREE.RepeatWrapping; tex.wrapT = THREE.RepeatWrapping;
          const rep = opts.repeat || [1, 1];
          tex.repeat.set(rep[0], rep[1]);
          tex.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
          if (opts.isColor !== false) tex.colorSpace = THREE.SRGBColorSpace;
          tex.needsUpdate = true;
          return tex;
        },
        wait(ms) { return new Promise((r) => setTimeout(r, Math.min(ms, 2000))); }
      };
    }

    function sanitizeObjectTransforms(obj) {
      let fixed = false;
      if (!isFinite(obj.position.x) || !isFinite(obj.position.y) || !isFinite(obj.position.z)) { obj.position.set(0, 0, 0); fixed = true; }
      if (!isFinite(obj.scale.x) || !isFinite(obj.scale.y) || !isFinite(obj.scale.z)) { obj.scale.set(1, 1, 1); fixed = true; }
      if (!isFinite(obj.rotation.x) || !isFinite(obj.rotation.y) || !isFinite(obj.rotation.z)) { obj.rotation.set(0, 0, 0); fixed = true; }
      if (fixed) addLog('WARN', `Sanitized NaN/Infinity transform on "${obj.name || obj.type}"`);
    }

    async function executeProceduralStep(stepObj, paceMs = 0, allowAutoFrame = true, isMcpStep = false) {
      if (stepObj.code.includes('// @clear')) {
        clearSceneRoot();
        stepObj.code = stepObj.code.replace(/\/\/\s*@clear/g, '').trim();
        addLog('PROC', `Step "${stepObj.title}" triggered // @clear (scene reset).`);
      }

      const prevUuids = new Set();
      buildRoot.traverse((o) => prevUuids.add(o.uuid));
      stepObj.status = 'running';
      hudBar.classList.add('show');
      hudBar.classList.remove('err', 'warn');
      hudStepTitle.textContent = `Step ${executedSteps.length}: ${stepObj.title}`;
      telemetry.phase = 'EXECUTING'; telemetry.phaseKind = 'accent';
      updateTelemetryUI(); renderStepList();

      const t0 = performance.now();
      const helpers = makeRuntimeHelpers();
      try {
        const fn = new AsyncFunction('THREE', 'root', 'state', 'helpers', stepObj.code);
        await fn(THREE, buildRoot, procState, helpers);

        const newLeafs = [];
        buildRoot.traverse((obj) => {
          if (prevUuids.has(obj.uuid)) return;
          sanitizeObjectTransforms(obj);
          obj.userData._vynaraStep = stepObj.title;
          if (obj.isMesh || obj.isInstancedMesh) {
            obj.castShadow = true; obj.receiveShadow = true;
            if (wireframeEnabled && obj.material) {
              (Array.isArray(obj.material) ? obj.material : [obj.material]).forEach((m) => { if ('wireframe' in m) m.wireframe = true; });
            }
            newLeafs.push(obj);
          } else if (obj.isLine || obj.isPoints) {
            newLeafs.push(obj);
          }
        });

        stepObj.meshesAdded = newLeafs.length;
        stepObj.ms = Math.round(performance.now() - t0);
        stepObj.status = 'done';
        addLog('PROC', `Step #${executedSteps.length} OK: "${stepObj.title}" (+${newLeafs.length} meshes, ${stepObj.ms}ms)`);

        if (newLeafs.length > 0) {
          scheduleSpawnAnimations(newLeafs, Math.max(paceMs, 260));
          if (allowAutoFrame && !userMovedCamera) {
            const box = computeBaseBoundingBox();
            if (!box.isEmpty()) frameBoxGoal(box);
          }
        }
      } catch (err) {
        stepObj.ms = Math.round(performance.now() - t0);
        stepObj.status = 'err';
        stepObj.error = `${err.name}: ${err.message}`;
        if (!isMcpStep) {
          lastFailedStep = stepObj;
          btnAutofix.style.display = 'inline-flex';
          badgeCode.className = 'nav-badge show err';
        }
        const hint = isMcpStep
          ? 'Returned error to Gemini Tasks so it can repair and resend this step.'
          : 'Engine will rotate to next API key with all existing 3D steps to repair & finish.';
        addLog('ERR', `Step #${executedSteps.length} FAILED: "${stepObj.title}" — ${err.name}: ${err.message}`, `${err.stack || ''}\n\n--- STEP CODE ---\n${stepObj.code.slice(0, 1500)}`, hint);
      }

      updateSceneMetrics(); renderStepList(); updateEmptyState();
      if (paceMs > 0) await new Promise((r) => setTimeout(r, paceMs));
      return stepObj.status === 'done';
    }

    function computeBaseBoundingBox() {
      const saved = activeAnimations.map((a) => ({ obj: a.obj, s: a.obj.scale.clone(), p: a.obj.position.clone(), v: a.obj.visible }));
      for (const a of activeAnimations) { a.obj.scale.copy(a.targetScale); a.obj.position.copy(a.targetPos); a.obj.visible = true; }
      buildRoot.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(buildRoot);
      for (const sv of saved) { sv.obj.scale.copy(sv.s); sv.obj.position.copy(sv.p); sv.obj.visible = sv.v; }
      return box;
    }

    function frameBoxGoal(box) {
      const size = new THREE.Vector3(), center = new THREE.Vector3();
      box.getSize(size); box.getCenter(center);
      if (!isFinite(size.x) || !isFinite(center.y)) return;
      const maxDim = Math.max(size.x, size.y, size.z, 1.5);
      const dist = (maxDim / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2))) * 1.58;
      const dir = camera.position.clone().sub(controls.target);
      if (dir.lengthSq() < 0.001) dir.set(0.7, 0.5, 0.85);
      dir.normalize();
      const nextPos = center.clone().addScaledVector(dir, THREE.MathUtils.clamp(dist, 2.5, 85));
      nextPos.y = Math.max(nextPos.y, center.y + maxDim * 0.2, 1.0);
      camLerpGoal = { pos: nextPos, target: center };
    }

    function syncStreamUI() {
      if (streamUiRaf) return;
      streamUiRaf = requestAnimationFrame(() => {
        streamUiRaf = 0;
        const tail = rawStreamText.length > 2600 ? '…\n' + rawStreamText.slice(-2600) : rawStreamText;
        miniStream.textContent = tail;
        miniStream.scrollTop = miniStream.scrollHeight;
        codeEditorEl.value = executedSteps.map((s) => `// @step: ${s.title}\n${s.code}\n// @end`).join('\n\n') || rawStreamText;
      });
    }

    function abortableSleep(ms, signal) {
      return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'));
        const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
        const onAbort = () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }

    // ---------------------------------------------------------
    // Resilient Multi-Key + Thinking + Token Continuation Streamer
    // ---------------------------------------------------------
    let liveTickTimer = null;
    function stopLiveTick() { if (liveTickTimer) { clearInterval(liveTickTimer); liveTickTimer = null; } }

    function setBuildingUI(active) {
      isBuilding = active;
      sendIcon.style.display = active ? 'none' : 'block';
      stopIcon.style.display = active ? 'block' : 'none';
      btnSend.classList.toggle('stop', active);
      btnSend.title = active ? 'Pause Build' : 'Build Live';
      hudBar.classList.toggle('streaming', active);
      badgeCode.className = active ? 'nav-badge show live' : (lastFailedStep ? 'nav-badge show err' : 'nav-badge');
      if (!active) stopLiveTick();
      updateTelemetryUI(); updateSceneMetrics(); updateEmptyState();
    }

    function abortBuild() {
      if (abortCtrl) { abortCtrl.abort('user'); abortCtrl = null; }
      isReplaying = false; stopLiveTick(); setBuildingUI(false);
    }

    function extractPartsFromCandidatePayload(parsed, stateStats, onTextDelta) {
      if (parsed?.error) {
        const msg = parsed.error.message || JSON.stringify(parsed.error);
        addLog('ERR', `API Error in stream: ${msg}`, parsed.error);
        throw new Error(msg);
      }
      if (parsed?.promptFeedback?.blockReason) {
        const br = parsed.promptFeedback.blockReason;
        addLog('ERR', `Prompt blocked by safety: ${br}`, parsed.promptFeedback);
        const e = new Error(`Prompt blocked (${br})`); e.nonRetryable = true; throw e;
      }
      if (parsed?.usageMetadata) stateStats.lastUsage = parsed.usageMetadata;
      if (parsed?.continuationToken) stateStats.continuationToken = parsed.continuationToken;

      const cand = parsed?.candidates?.[0];
      if (!cand) return;
      if (cand.continuationToken) stateStats.continuationToken = cand.continuationToken;

      if (cand.finishReason && cand.finishReason !== 'FINISH_REASON_UNSPECIFIED') {
        stateStats.finishReason = cand.finishReason;
        addLog(
          cand.finishReason === 'STOP' ? 'STREAM' : 'WARN',
          `Candidate finishReason: ${cand.finishReason}`,
          stateStats.lastUsage || cand.safetyRatings || null,
          cand.finishReason === 'MAX_TOKENS'
            ? 'Hit output token cap — incomplete tail discarded & next API key will seamlessly continue!'
            : cand.finishReason === 'CONTINUATION'
              ? 'Server requested automatic continuation hop (long output > 65,536).'
              : cand.finishReason === 'SAFETY' ? 'Safety filter stopped generation.' : ''
        );
      }

      const parts = cand?.content?.parts;
      if (!Array.isArray(parts)) return;
      for (const p of parts) {
        if (p.thought === true) {
          telemetry.thoughtChars += (typeof p.text === 'string' ? p.text.length : 0);
          telemetry.phase = 'THINKING'; telemetry.phaseKind = 'accent';
          if (performance.now() - stateStats.lastThoughtLog > 2500) {
            stateStats.lastThoughtLog = performance.now();
            addLog('STREAM', `AI thinking tokens (${telemetry.thoughtChars} chars)…`);
          }
          continue;
        }
        if (typeof p.text === 'string' && p.text.length > 0) {
          if (!stateStats.firstCodeLogged) {
            stateStats.firstCodeLogged = true;
            addLog('STREAM', `First procedural code token (+${Math.round(performance.now() - telemetry.reqStartMs)}ms)!`);
          }
          telemetry.codeChars += p.text.length;
          telemetry.phase = 'STREAMING'; telemetry.phaseKind = 'accent';
          onTextDelta(p.text);
        }
      }
    }

    async function readSingleSseResponse(res, stateStats, onTextDelta) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let lineBuf = '';
      let rawFallback = '';
      let sawSse = false;
      let emitted = false;
      let lastChunkLog = performance.now();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        telemetry.chunks++;
        telemetry.rxBytes += value.byteLength;
        const decoded = decoder.decode(value, { stream: true });
        if (telemetry.chunks === 1) addLog('STREAM', `Chunk #1 (${value.byteLength}B, +${Math.round(performance.now() - telemetry.reqStartMs)}ms)`);
        else if (performance.now() - lastChunkLog > 3500) {
          lastChunkLog = performance.now();
          addLog('STREAM', `Alive: ${telemetry.chunks} chunks · RX ${fmtBytes(telemetry.rxBytes)} · code ${fmtBytes(telemetry.codeChars)} · thought ${telemetry.thoughtChars}ch`);
        }
        if (!sawSse && rawFallback.length < 250000) rawFallback += decoded;
        lineBuf += decoded;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          sawSse = true;
          const jsonStr = line.slice(5).trim();
          if (!jsonStr || jsonStr === '[DONE]') continue;
          try {
            const parsed = JSON.parse(jsonStr);
            extractPartsFromCandidatePayload(parsed, stateStats, (txt) => { emitted = true; onTextDelta(txt); });
          } catch (pe) {
            addLog('WARN', `Malformed SSE JSON ignored: ${pe.message}`, jsonStr.slice(0, 200));
          }
        }
        updateTelemetryUI();
      }

      if (lineBuf.startsWith('data:')) {
        sawSse = true;
        const jsonStr = lineBuf.slice(5).trim();
        if (jsonStr && jsonStr !== '[DONE]') {
          try {
            const parsed = JSON.parse(jsonStr);
            extractPartsFromCandidatePayload(parsed, stateStats, (txt) => { emitted = true; onTextDelta(txt); });
          } catch {}
        }
      }

      if (!sawSse && rawFallback.trim()) {
        addLog('WARN', 'Plain JSON fallback parse…');
        try {
          const parsed = JSON.parse(rawFallback);
          for (const item of (Array.isArray(parsed) ? parsed : [parsed])) {
            extractPartsFromCandidatePayload(item, stateStats, (txt) => { emitted = true; onTextDelta(txt); });
          }
        } catch {}
      }
      return emitted;
    }

    async function callGeminiStreamResilient(contents, userSignal, passNum, onTextDelta) {
      const primaryModel = getActiveModelId();
      const modelCandidates = getFallbackModelCandidates(primaryModel);
      const maxRounds = Math.max(1, Number(settings.maxRetryRounds) || 3);
      const timeoutSec = Math.max(20, Number(settings.reqTimeoutSec) || 90);

      telemetry.passNum = passNum;
      telemetry.reqStartMs = performance.now();
      telemetry.ttfbMs = null;
      telemetry.rxBytes = 0;
      telemetry.chunks = 0;
      telemetry.thoughtChars = 0;
      telemetry.codeChars = 0;

      let lastHeartbeatSec = 0;
      stopLiveTick();
      liveTickTimer = setInterval(() => {
        if (!isBuilding) return;
        const sec = Math.floor((performance.now() - telemetry.reqStartMs) / 1000);
        updateTelemetryUI();
        if (telemetry.ttfbMs === null && telemetry.phase === 'DNS/FETCH') {
          hudStepTitle.textContent = `P${passNum} · ${telemetry.model} · ${telemetry.keyLabel} (${sec}s)`;
          if (sec >= 12 && sec - lastHeartbeatSec >= 12) {
            lastHeartbeatSec = sec;
            addLog('WARN', `Waiting ${sec}s for HTTP headers from ${telemetry.model} (${telemetry.thinking})…`, null, 'High / Extra High thinking levels often take 20-70s before sending HTTP 200.');
          }
        } else if (telemetry.codeChars === 0 && telemetry.thoughtChars > 0) {
          hudStepTitle.textContent = `P${passNum} · AI thinking… (${sec}s · ${telemetry.thoughtChars}ch)`;
        }
      }, 1000);

      let lastErr = null;
      let tokenOverride = null;
      let thinkOverride = settings.thinkingLevel || 'default';
      let omitTemp = false;

      for (let mIdx = 0; mIdx < modelCandidates.length; mIdx++) {
        const modelId = modelCandidates[mIdx];
        let maxOut = tokenOverride || getEffectiveMaxOutputTokens();
        let curThink = thinkOverride;
        if (mIdx > 0) {
          addLog('WARN', `Switching to Backup Fallback Model: "${modelId}" (passing all built 3D data)…`);
          toast(`Switching to backup model: ${modelId}`, 'warn', 2600);
        }

        let skipToNextModel = false;
        for (let round = 1; round <= maxRounds && !skipToNextModel; round++) {
          const order = pickKeyCandidateOrder(true);
          if (order.length === 0) throw new Error('No API keys configured.');

          if (round > 1) {
            const delayMs = round === 2 ? 3000 : (round === 3 ? 6000 : 10000);
            telemetry.phase = `RETRY ${round}/${maxRounds}`;
            telemetry.phaseKind = 'warn';
            hudBar.classList.add('warn');
            hudStepTitle.textContent = `Server busy — retry round ${round}/${maxRounds} in ${delayMs / 1000}s…`;
            addLog('WARN', `Retrying round ${round}/${maxRounds} on "${modelId}" in ${delayMs / 1000}s…`);
            updateTelemetryUI();
            await abortableSleep(delayMs, userSignal);
            hudBar.classList.remove('warn');
          }

          for (let attempt = 0; attempt < order.length; attempt++) {
            const keyIdx = order[attempt];
            const keyObj = settings.keys[keyIdx];
            if (userSignal.aborted) throw new DOMException('Aborted', 'AbortError');

            const genCfg = { maxOutputTokens: maxOut };
            if (!omitTemp) genCfg.temperature = Number(settings.temperature) || 0.45;
            if (curThink && curThink !== 'default') {
              genCfg.thinkingConfig = { thinkingLevel: curThink };
            }

            const payloadObj = {
              systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
              contents,
              generationConfig: genCfg
            };
            const payloadJson = JSON.stringify(payloadObj);

            telemetry.model = modelId;
            telemetry.thinking = curThink;
            telemetry.maxTok = maxOut;
            telemetry.keyLabel = `Key #${keyIdx + 1}`;
            telemetry.phase = 'DNS/FETCH';
            telemetry.phaseKind = 'accent';
            telemetry.httpStatus = 'WAIT';
            telemetry.txBytes = payloadJson.length;
            telemetry.ttfbMs = null;
            telemetry.reqStartMs = performance.now();
            lastHeartbeatSec = 0;
            updateTelemetryUI();

            const rawUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(keyObj.key)}`;
            addLog('NET', `P${passNum} R${round} Key #${keyIdx + 1}/${settings.keys.length} → "${modelId}" (think=${curThink}, maxOut=${maxOut}, TX=${fmtBytes(payloadJson.length)})`);
            setStatus(`P${passNum} · Key #${keyIdx + 1} · ${modelId.replace(/^gemini-/, 'g')}`, 'busy');

            const reqAc = new AbortController();
            const onUserAbort = () => reqAc.abort('user');
            userSignal.addEventListener('abort', onUserAbort, { once: true });
            let timedOut = false;
            const headersTimeout = setTimeout(() => {
              timedOut = true;
              addLog('ERR', `Headers timeout (${timeoutSec}s) on Key #${keyIdx + 1} / ${modelId}`);
              reqAc.abort('timeout');
            }, timeoutSec * 1000);

            try {
              const tFetch = performance.now();
              const res = await fetch(rawUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payloadJson, signal: reqAc.signal });
              clearTimeout(headersTimeout);

              const ttfb = Math.round(performance.now() - tFetch);
              telemetry.ttfbMs = ttfb;
              telemetry.httpStatus = String(res.status);

              if (!res.ok) {
                const errText = await res.text().catch(() => '');
                let errJson = null; try { errJson = JSON.parse(errText); } catch {}
                const msg = errJson?.error?.message || errText.slice(0, 240) || `HTTP ${res.status}`;
                addLog('ERR', `HTTP ${res.status} (${ttfb}ms) [${modelId} / Key #${keyIdx + 1}] — ${msg}`, errJson || errText, diagnoseHttpError(res.status, msg, modelId));
                const err = new Error(msg); err.httpStatus = res.status; throw err;
              }

              markKeyResult(keyIdx, 'ok', '');
              telemetry.phase = 'HEADERS OK'; telemetry.phaseKind = 'ok'; updateTelemetryUI();
              hudStepTitle.textContent = `P${passNum} · HTTP 200 · Streaming live…`;
              addLog('NET', `HTTP 200 OK · TTFB ${ttfb}ms · Key #${keyIdx + 1} · "${modelId}" · think=${curThink}`);

              const stateStats = { lastThoughtLog: 0, firstCodeLogged: false, finishReason: '', lastUsage: null, continuationToken: null };
              let emittedAny = await readSingleSseResponse(res, stateStats, onTextDelta);

              // Native Gemini 4 multi-hop long decode (> 65,536 tokens)
              let hop = 0;
              while (stateStats.finishReason === 'CONTINUATION' && stateStats.continuationToken && hop < 8 && !userSignal.aborted) {
                hop++;
                addLog('STREAM', `Following native Gemini continuationToken hop #${hop}…`);
                hudStepTitle.textContent = `P${passNum} · Long output hop #${hop}…`;
                const contPayload = JSON.stringify({ ...payloadObj, continuationToken: stateStats.continuationToken });
                stateStats.finishReason = '';
                stateStats.continuationToken = null;
                const contRes = await fetch(rawUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: contPayload, signal: userSignal });
                if (!contRes.ok) {
                  const ctErr = await contRes.text().catch(() => '');
                  addLog('WARN', `continuationToken hop #${hop} failed (HTTP ${contRes.status}) — switching to step checkpoint handoff!`, ctErr.slice(0, 300));
                  stateStats.finishReason = 'MAX_TOKENS';
                  break;
                }
                const hopEmitted = await readSingleSseResponse(contRes, stateStats, onTextDelta);
                if (hopEmitted) emittedAny = true;
              }

              if (stateStats.lastUsage) {
                addLog('STREAM', `Usage: in=${stateStats.lastUsage.promptTokenCount ?? '?'} · out=${stateStats.lastUsage.candidatesTokenCount ?? '?'} · thought=${stateStats.lastUsage.thoughtsTokenCount ?? 0} · finish=${stateStats.finishReason || 'STOP'}`, stateStats.lastUsage);
              }

              if (!emittedAny) {
                const e = new Error(`Model "${modelId}" returned empty text (finish=${stateStats.finishReason || '?'}).`);
                e.httpStatus = 502; throw e;
              }

              return { keyIdx, modelId, finishReason: stateStats.finishReason || 'STOP', usage: stateStats.lastUsage };
            } catch (err) {
              clearTimeout(headersTimeout);
              if (userSignal.aborted) throw new DOMException('Aborted', 'AbortError');
              if (err.nonRetryable) throw err;

              lastErr = timedOut ? new Error(`Timeout (${timeoutSec}s) on ${modelId}`) : err;
              const st = err.httpStatus || 0;

              // Properly categorize key health (NEVER mark key invalid on 503/500/502!)
              if (st === 429) markKeyResult(keyIdx, 'limited', err.message);
              else if (st === 401 || st === 403 || (st === 400 && /api[\s_-]?key|expired|invalid.*key/i.test(err.message))) markKeyResult(keyIdx, 'bad', err.message);
              else if (st === 503 || st === 500 || st === 502) markKeyResult(keyIdx, 'ok', `Model ${st}`);

              // Mid-stream network break after partial text? Hand completed steps to next key!
              if (telemetry.codeChars > 400 && (timedOut || st === 0)) {
                addLog('WARN', `Stream dropped after ${fmtBytes(telemetry.codeChars)} — handing completed steps to next API key!`);
                return { keyIdx, modelId, finishReason: 'STREAM_DROP', usage: null };
              }

              // Auto-step-down unsupported thinkingLevel on HTTP 400
              if (st === 400 && /thinking/i.test(err.message) && curThink !== 'default') {
                const nextThink = curThink === 'xhigh' ? 'high' : (curThink === 'minimal' ? 'low' : 'default');
                addLog('WARN', `Model "${modelId}" rejected thinkingLevel="${curThink}" — auto-falling back to "${nextThink}" and retrying!`);
                curThink = nextThink;
                attempt--;
                continue;
              }

              // Auto-omit temperature if rejected on HTTP 400
              if (st === 400 && /temperature/i.test(err.message) && !omitTemp) {
                addLog('WARN', `Model "${modelId}" rejected temperature — omitting and retrying!`);
                omitTemp = true;
                attempt--;
                continue;
              }

              // Auto-downgrade maxOutputTokens if rejected on HTTP 400
              if (st === 400 && /maxoutputtokens|max_output_tokens|output.*token|exceeds|token limit/i.test(err.message) && maxOut > 8192) {
                maxOut = maxOut > 65536 ? 65536 : (maxOut > 32768 ? 32768 : (maxOut > 16384 ? 16384 : 8192));
                tokenOverride = maxOut;
                addLog('WARN', `Auto-downgrading maxOutputTokens to ${maxOut} and retrying…`);
                attempt--;
                continue;
              }

              // Missing model? Jump straight to Backup Fallback Model!
              if (st === 404) {
                skipToNextModel = true;
                break;
              }

              if (attempt < order.length - 1) {
                toast(`Key #${keyIdx + 1} (${st || 'drop'}) → trying Key #${order[attempt + 1] + 1}`, 'warn', 2000);
                continue;
              }
            } finally {
              userSignal.removeEventListener('abort', onUserAbort);
            }
          }
        }
      }

      telemetry.phase = 'ERROR'; telemetry.phaseKind = 'err'; updateTelemetryUI();
      throw lastErr || new Error('All keys and fallback models failed.');
    }

    // ---------------------------------------------------------
    // Build Turn Prompt Composer (Passes Full Built 3D Data Forward!)
    // ---------------------------------------------------------
    function buildTurnContents(session) {
      const doneSteps = executedSteps.filter((s) => s.status === 'done');
      const existingCodeAll = doneSteps.map((s) => `// @step: ${s.title}\n${s.code}\n// @end`).join('\n\n');
      const existingCodeClipped = existingCodeAll.length > 58000 ? '// [...earlier steps omitted...]\n' + existingCodeAll.slice(-58000) : existingCodeAll;
      const stateSummary = inspectStateSummary(procState);
      const boxSummary = getSceneBoxSummary();
      const parts = [];

      if (session.pendingFix) {
        const f = session.pendingFix;
        parts.push({
          text: `AUTO-REPAIR & CONTINUE REQUEST:
Original user 3D goal: ${session.originalPrompt}

ALREADY COMPLETED STEPS (LIVE ON root — DO NOT repeat or emit // @clear):
${existingCodeClipped || '(none yet)'}

LIVE state VARIABLES CURRENTLY DEFINED:
${stateSummary}
CURRENT SCENE BOUNDS: ${boxSummary}

BROKEN STEP THAT FAILED:
Step Name: ${f.title}
Error: ${f.error}
Broken Code:
${f.code}

INSTRUCTIONS:
1. Emit the FIXED version of step "${f.title}" first (use state.* for shared variables from earlier steps!).
2. Immediately continue emitting any remaining steps needed to finish the complete 3D model described in the original goal.
3. End with // @complete after the final // @end.`
        });
      } else if (doneSteps.length > 0 && (session.continueCount > 0 || session.truncatedStepTitle || session.isRefine)) {
        const modeLabel = session.truncatedStepTitle
          ? `CONTINUATION AFTER OUTPUT TRUNCATION (cut off during step "${session.truncatedStepTitle}").`
          : session.isRefine && session.continueCount === 0
            ? `USER REFINEMENT REQUEST: ${session.originalPrompt}`
            : `CONTINUATION REQUEST — finish remaining steps of the 3D model.`;
        parts.push({
          text: `${modeLabel}
Original user 3D goal: ${session.originalPrompt}

ALREADY COMPLETED & LIVE ON root (DO NOT repeat these steps and DO NOT emit // @clear!):
${existingCodeClipped}

LIVE state INVENTORY:
${stateSummary}
CURRENT SCENE BOUNDS: ${boxSummary}

INSTRUCTIONS:
- Start DIRECTLY from ${session.truncatedStepTitle ? `a clean, compact version of step "${session.truncatedStepTitle}"` : 'the next missing step'}.
- Reuse existing state.* properties cleanly (check the LIVE state INVENTORY above!).
- Keep code clean and compact so everything finishes cleanly.
- End with // @complete after the final // @end.`
        });
      } else {
        parts.push({ text: `Procedurally build in 3D: ${session.originalPrompt}` });
      }

      if (session.refImage) {
        parts.push({ inlineData: { mimeType: session.refImage.mimeType, data: session.refImage.data } });
      }

      return [{ role: 'user', parts }];
    }

    // ---------------------------------------------------------
    // Main Resilient Multi-Pass Live Build Orchestrator
    // ---------------------------------------------------------
    async function runBuildSession(session) {
      if (settings.keys.length === 0) {
        toast('Please add a Google Gemini API key first.', 'warn');
        switchTab('settings'); setTimeout(() => $('api-key-input').focus(), 200);
        return;
      }

      buildSession = session;
      session.finished = false;
      abortCtrl = new AbortController();
      const signal = abortCtrl.signal;
      setBuildingUI(true);
      updateResumeButtons();
      hudBar.classList.add('show'); hudBar.classList.remove('err', 'warn');

      const maxContinuations = Math.max(1, Number(settings.maxContinuations) || 4);
      const maxFixes = 3;

      try {
        while (!signal.aborted) {
          const passNum = session.continueCount + session.fixCount + 1;
          const isFixPass = !!session.pendingFix;
          const turnType = isFixPass ? 'AUTO-FIX' : (executedSteps.length > 0 && (session.continueCount > 0 || session.truncatedStepTitle) ? 'CONTINUE' : (session.isRefine ? 'REFINE' : 'BUILD'));

          addLog('SYS', `=== Pass #${passNum} [${turnType}] · ${executedSteps.filter((s) => s.status === 'done').length} built step(s) carried forward ===`);
          hudStepTitle.textContent = isFixPass
            ? `P${passNum} · Repairing "${session.pendingFix.title}"…`
            : (turnType === 'CONTINUE' ? `P${passNum} · Continuing from ${executedSteps.length} steps…` : `Connecting to ${getActiveModelId()}…`);

          const contents = buildTurnContents(session);
          session.pendingFix = null;

          let localBuffer = '';
          let parsedCursor = 0;
          const stepQueue = [];
          let streamEnded = false;
          let stepsExecutedThisTurn = 0;
          let stepFailedThisTurn = null;

          const executorPromise = (async () => {
            while (!streamEnded || stepQueue.length > 0) {
              if (signal.aborted) break;
              if (stepQueue.length === 0) { await new Promise((r) => setTimeout(r, 35)); continue; }
              const next = stepQueue.shift();
              const stepObj = { id: `s_${Date.now()}_${executedSteps.length}`, title: next.title, code: next.code, status: 'running', error: '', meshesAdded: 0, ms: 0 };
              executedSteps.push(stepObj);
              stepsExecutedThisTurn++;
              const ok = await executeProceduralStep(stepObj, Number(settings.pacingMs) || 0, !session.isRefine);
              if (!ok) stepFailedThisTurn = stepObj;
            }
          })();

          let resMeta;
          try {
            resMeta = await callGeminiStreamResilient(contents, signal, passNum, (delta) => {
              localBuffer += delta;
              rawStreamText += delta;
              syncStreamUI();
              const { steps, newCursor } = parseCompleteStepsFromBuffer(localBuffer, parsedCursor);
              if (steps.length > 0) {
                parsedCursor = newCursor;
                for (const s of steps) {
                  stepQueue.push(s);
                  addLog('PROC', `Queued step: "${s.title}" (${s.code.length} chars)`);
                }
              }
            });
          } finally {
            streamEnded = true;
          }

          await executorPromise;
          if (signal.aborted) break;

          const normalized = localBuffer.replace(/\r\n/g, '\n');
          if (/\/\/\s*@complete\b/.test(normalized)) session.completedMarkerSeen = true;

          const wasTruncated = resMeta.finishReason === 'MAX_TOKENS' || resMeta.finishReason === 'STREAM_DROP';
          if (wasTruncated) {
            const cutTitle = peekIncompleteStepTitle(normalized, parsedCursor);
            session.truncatedStepTitle = cutTitle || 'next remaining step';
            addLog('WARN', `Truncated output (${resMeta.finishReason}) — discarded incomplete "${session.truncatedStepTitle}". Keeping ${executedSteps.filter((s) => s.status === 'done').length} live steps!`);

            if (settings.autoContinue && session.continueCount < maxContinuations) {
              session.continueCount++;
              hudBar.classList.add('warn');
              hudStepTitle.textContent = `Output limit hit — handing off to next key (${session.continueCount}/${maxContinuations})…`;
              toast(`Output truncated — auto-continuing on next key (${session.continueCount}/${maxContinuations})…`, 'warn', 2800);
              await abortableSleep(900, signal);
              continue;
            }
          } else {
            session.truncatedStepTitle = '';
            const remainder = parseTrailingFallbackStep(normalized, parsedCursor);
            if (remainder) {
              const stepObj = { id: `s_${Date.now()}_${executedSteps.length}`, title: remainder.title, code: remainder.code, status: 'running', error: '', meshesAdded: 0, ms: 0 };
              executedSteps.push(stepObj);
              stepsExecutedThisTurn++;
              const ok = await executeProceduralStep(stepObj, Number(settings.pacingMs) || 0, !session.isRefine);
              if (!ok) {
                stepFailedThisTurn = stepObj;
                if (stepObj.error.startsWith('SyntaxError')) executedSteps.pop();
              }
            }
          }

          // Mid-build Auto-Repair + Continue
          if (settings.autoFix && stepFailedThisTurn && session.fixCount < maxFixes) {
            session.fixCount++;
            const idx = executedSteps.indexOf(stepFailedThisTurn);
            if (idx >= 0) executedSteps.splice(idx, 1);
            session.pendingFix = { title: stepFailedThisTurn.title, code: stepFailedThisTurn.code, error: stepFailedThisTurn.error };
            lastFailedStep = null;
            btnAutofix.style.display = 'none';
            hudBar.classList.add('warn');
            hudStepTitle.textContent = `Repairing "${session.pendingFix.title}" on next API key…`;
            toast('Step error — circling to next API key to repair & finish…', 'warn', 2600);
            await abortableSleep(900, signal);
            continue;
          }

          // Smart continuation if STOP happened too early with < 2 meshes and no // @complete
          const statsNow = computeSceneStats();
          if (settings.autoContinue && !session.completedMarkerSeen && !wasTruncated && stepsExecutedThisTurn > 0 && statsNow.meshes < 2 && session.continueCount < maxContinuations) {
            session.continueCount++;
            addLog('WARN', `Stopped early (${statsNow.meshes} mesh) with no // @complete — auto-continuing on next key…`);
            await abortableSleep(800, signal);
            continue;
          }

          session.finished = true;
          lastFailedStep = stepFailedThisTurn || null;
          if (!lastFailedStep) btnAutofix.style.display = 'none';
          if (session.refImage && !session.isRefine) clearReferenceImage();

          if (!userMovedCamera && buildRoot.children.length > 0 && !session.isRefine) {
            const box = computeBaseBoundingBox();
            if (!box.isEmpty()) frameBoxGoal(box);
          }

          const stats = computeSceneStats();
          if (stats.meshes > 0) {
            telemetry.phase = 'DONE'; telemetry.phaseKind = 'ok';
            hudStepTitle.textContent = `Complete — ${executedSteps.length} steps · ${stats.meshes} meshes`;
            setStatus('Build Complete', 'ok');
            toast(`Complete! Built ${stats.meshes} meshes across ${executedSteps.length} steps.`, 'ok', 3400);
            setBuildMode('refine');
          } else {
            telemetry.phase = 'DONE (0 MESH)'; telemetry.phaseKind = 'warn';
            hudStepTitle.textContent = 'Finished (0 meshes — tap Log)';
            setStatus('Check Log', 'warn');
            toast('No meshes created — tap Log bubble.', 'warn', 3600);
          }
          break;
        }
      } catch (err) {
        if (err.name === 'AbortError') {
          telemetry.phase = 'PAUSED'; telemetry.phaseKind = 'warn';
          hudStepTitle.textContent = `Paused (${executedSteps.length} steps saved) — tap Resume`;
          setStatus('Paused · Resume', 'warn');
        } else {
          hudBar.classList.add('err');
          const kept = executedSteps.filter((s) => s.status === 'done').length;
          hudStepTitle.textContent = `Paused: ${err.message.slice(0, 42)} (${kept} steps kept)`;
          setStatus('Error · Tap Resume', 'err');
          toast(`Paused after retries (${kept} steps kept). Tap Resume anytime.`, 'err', 5000);
          addLog('ERR', `Build paused after exhausting retries/fallbacks: ${err.message}`, err, 'All built 3D steps and your reference image are kept in memory. Switch models or add keys, then tap Resume.');
        }
      } finally {
        abortCtrl = null;
        setBuildingUI(false);
        codeEditorEl.value = executedSteps.map((s) => `// @step: ${s.title}\n${s.code}\n// @end`).join('\n\n') || rawStreamText;
        renderStepList();
        updateSceneMetrics();
        updateResumeButtons();
      }
    }

    async function startLiveBuild(userPromptOverride = null) {
      if (isBuilding) {
        abortBuild();
        setStatus('Paused', 'warn');
        toast('Build paused — tap Resume to continue from existing steps.', 'warn');
        return;
      }
      const rawPrompt = userPromptOverride !== null ? userPromptOverride : promptInput.value.trim();
      if (!rawPrompt && !refImage) { toast('Type a 3D description or upload a reference image.', 'warn'); return; }

      const effectivePrompt = rawPrompt || 'Analyze the attached reference image carefully and procedurally build a faithful, richly detailed 3D model matching its silhouette, proportions, colors, and materials.';
      const isRefine = buildMode === 'refine' && executedSteps.length > 0;

      if (!isRefine) {
        clearSceneRoot();
        executedSteps = [];
        rawStreamText = '';
        lastFailedStep = null;
        btnAutofix.style.display = 'none';
        userMovedCamera = false;
        camLerpGoal = null;
      }

      lastUserPrompt = effectivePrompt;
      promptInput.value = '';
      autoResizePrompt();

      const session = {
        originalPrompt: effectivePrompt,
        refImage: refImage ? { ...refImage } : null,
        isRefine,
        completedMarkerSeen: false,
        truncatedStepTitle: '',
        pendingFix: null,
        continueCount: 0,
        fixCount: 0,
        finished: false
      };

      await runBuildSession(session);
    }

    async function resumeIncompleteBuild() {
      if (isBuilding) return;
      if (!buildSession) { toast('No paused build to resume.', 'warn'); return; }
      if (refImage && !buildSession.refImage) buildSession.refImage = { ...refImage };
      buildSession.continueCount = 0;
      buildSession.fixCount = 0;
      if (lastFailedStep) {
        buildSession.pendingFix = { title: lastFailedStep.title, code: lastFailedStep.code, error: lastFailedStep.error };
        const idx = executedSteps.indexOf(lastFailedStep);
        if (idx >= 0) executedSteps.splice(idx, 1);
        lastFailedStep = null;
      }
      addLog('SYS', `Resuming build session from ${executedSteps.length} existing step(s)…`);
      await runBuildSession(buildSession);
    }

    async function replayStepsLive(stepsToRun = null) {
      const source = (stepsToRun || executedSteps).filter((s) => s.status !== 'err').map((s) => ({ title: s.title, code: s.code }));
      if (source.length === 0) { toast('Nothing to replay yet.', 'warn'); return; }
      if (isBuilding) abortBuild();
      switchTab('builder');
      isReplaying = true;
      setBuildingUI(true);
      clearSceneRoot();
      executedSteps = [];
      lastFailedStep = null;
      btnAutofix.style.display = 'none';
      userMovedCamera = false;
      const speed = Number($('replay-speed').value) || 1;
      const pace = Math.round((Number(settings.pacingMs) || 350) / speed);
      hudBar.classList.add('show');
      setStatus(`Replaying ${speed}x…`, 'busy');
      addLog('PROC', `Replaying ${source.length} steps at ${speed}x…`);
      try {
        for (const item of source) {
          if (!isReplaying) break;
          const stepObj = { id: `r_${Date.now()}_${executedSteps.length}`, title: item.title, code: item.code, status: 'running', error: '', meshesAdded: 0, ms: 0 };
          executedSteps.push(stepObj);
          await executeProceduralStep(stepObj, pace, true);
        }
        telemetry.phase = 'IDLE'; telemetry.phaseKind = '';
        hudStepTitle.textContent = `Replay Complete — ${executedSteps.length} steps`;
        setStatus('Ready', 'ok');
      } finally {
        isReplaying = false;
        setBuildingUI(false);
      }
    }

    async function runEditorCode() {
      const src = codeEditorEl.value.trim();
      if (!src) { toast('Code editor is empty.', 'warn'); return; }
      const { steps, newCursor, normalized } = parseCompleteStepsFromBuffer(src, 0);
      const tail = parseTrailingFallbackStep(normalized, newCursor);
      if (tail) steps.push(tail);
      if (steps.length === 0) steps.push({ title: 'Custom Script', code: sanitizeStepCode(src) });
      rawStreamText = src;
      await replayStepsLive(steps);
    }

    // ---------------------------------------------------------
    // UI Rendering
    // ---------------------------------------------------------
    function renderStepList() {
      if (executedSteps.length === 0) {
        stepListEl.innerHTML = `<div style="font-size:12.5px; color:var(--text-dim); text-align:center; padding:18px 8px;">No procedural steps executed yet. Start a build from the Builder tab.</div>`;
        return;
      }
      stepListEl.innerHTML = executedSteps.map((s, idx) => `
        <div class="step-item ${s.status === 'err' ? 'err' : s.status === 'running' ? 'running' : ''}" data-step-idx="${idx}">
          <div class="step-head">
            <div class="step-left"><span class="step-badge">#${idx + 1}</span><span class="step-name">${escapeHtml(s.title)}</span></div>
            <span class="step-meta">${s.status === 'running' ? 'running…' : s.status === 'err' ? 'ERROR' : `+${s.meshesAdded}m · ${s.ms}ms`}</span>
          </div>
          <div class="step-body">${s.error ? `<div class="step-err-msg">${escapeHtml(s.error)}</div>` : ''}${escapeHtml(s.code)}</div>
        </div>
      `).join('');
    }
    stepListEl.addEventListener('click', (e) => { const h = e.target.closest('.step-head'); if (h) h.parentElement.classList.toggle('open'); });

    function renderKeyList() {
      normalizeKeyIndex();
      const wrap = $('key-list');
      if (settings.keys.length === 0) {
        wrap.innerHTML = `<div style="font-size:12px; color:var(--text-dim); text-align:center; padding:14px 8px; border:1px dashed var(--border); border-radius:10px;">No API keys added yet. Paste your Gemini API key above.</div>`;
        updateEmptyState(); return;
      }
      wrap.innerHTML = settings.keys.map((k, idx) => {
        const isActive = idx === settings.activeKeyIndex;
        const stClass = k.status === 'bad' ? 'bad' : k.status === 'limited' ? 'limited' : '';
        const stLabel = k.status === 'bad' ? 'Invalid/Err' : k.status === 'limited' ? 'Rate Limited' : 'Ready';
        return `
          <div class="key-item ${isActive ? 'active' : ''} ${stClass}">
            <div class="key-info">
              <div class="key-top">
                <span class="key-idx">#${idx + 1}</span>
                <span class="key-label">${escapeHtml(k.label || `API Key ${idx + 1}`)}</span>
                <span class="key-status ${stClass}">${isActive ? 'Next · ' : ''}${stLabel}</span>
              </div>
              <div class="key-mask">${escapeHtml(maskKey(k.key))} · ${k.uses || 0} calls${k.lastError ? ` · ${escapeHtml(k.lastError.slice(0, 38))}` : ''}</div>
            </div>
            <div class="key-actions">
              <button class="icon-btn" data-act="use" data-idx="${idx}" title="Set Active"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="20 6 9 17 4 12"/></svg></button>
              <button class="icon-btn" data-act="test" data-idx="${idx}" title="Test Key"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></svg></button>
              <button class="icon-btn" data-act="del" data-idx="${idx}" title="Delete Key" style="color:var(--err);"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/></svg></button>
            </div>
          </div>`;
      }).join('');
      updateEmptyState();
    }

    $('key-list').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-act]'); if (!btn) return;
      const idx = Number(btn.dataset.idx), act = btn.dataset.act, keyObj = settings.keys[idx]; if (!keyObj) return;
      if (act === 'use') {
        settings.activeKeyIndex = idx; saveSettings(); renderKeyList();
        addLog('SYS', `Pinned active key to #${idx + 1}.`); toast(`Active key set to #${idx + 1}`, 'ok', 1800);
      } else if (act === 'del') {
        settings.keys.splice(idx, 1); normalizeKeyIndex(); saveSettings(); renderKeyList();
        addLog('SYS', `Removed API key #${idx + 1}.`); toast('Key removed', 'info', 1800);
      } else if (act === 'test') {
        btn.disabled = true; const t0 = performance.now();
        try {
          const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=5&key=${encodeURIComponent(keyObj.key)}`);
          const ms = Math.round(performance.now() - t0);
          if (!res.ok) { const b = await res.json().catch(() => ({})); const err = new Error(b?.error?.message || `HTTP ${res.status}`); err.httpStatus = res.status; throw err; }
          markKeyResult(idx, 'ok', ''); addLog('NET', `Key #${idx + 1} verified OK in ${ms}ms.`); toast(`Key #${idx + 1} is valid (${ms}ms)!`, 'ok', 2200);
        } catch (err) {
          markKeyResult(idx, err.httpStatus === 429 ? 'limited' : 'bad', err.message);
          addLog('ERR', `Key #${idx + 1} test failed: ${err.message}`, err, diagnoseHttpError(err.httpStatus || 0, err.message));
          toast(`Key #${idx + 1} failed: ${err.message}`, 'err', 3500);
        } finally { btn.disabled = false; }
      }
    });

    function renderModelSelect() {
      const sel = $('model-select');
      const fbSel = $('fallback-model-select');
      const models = getFilteredModels();

      if (models.length === 0) {
        const cur = settings.selectedModel || 'gemini-4-hydrogen';
        sel.innerHTML = `<option value="${escapeHtml(cur)}">${escapeHtml(cur)} (tap sync icon to fetch live)</option>`;
        fbSel.innerHTML =
          `<option value="auto" ${settings.fallbackModel === 'auto' ? 'selected' : ''}>Auto (best alternative model)</option>` +
          `<option value="gemini-4-hydrogen" ${settings.fallbackModel === 'gemini-4-hydrogen' ? 'selected' : ''}>gemini-4-hydrogen</option>` +
          `<option value="gemini-3.8-flash" ${settings.fallbackModel === 'gemini-3.8-flash' ? 'selected' : ''}>gemini-3.8-flash</option>` +
          `<option value="none" ${settings.fallbackModel === 'none' ? 'selected' : ''}>None (stay on primary model)</option>`;
        return;
      }

      sel.innerHTML = models.map((m) => `<option value="${escapeHtml(m.id)}" ${m.id === settings.selectedModel ? 'selected' : ''}>${escapeHtml(m.displayName || m.id)} (${escapeHtml(m.id)})</option>`).join('');
      if (!models.some((m) => m.id === settings.selectedModel)) { settings.selectedModel = models[0].id; sel.value = settings.selectedModel; }

      fbSel.innerHTML =
        `<option value="auto" ${settings.fallbackModel === 'auto' ? 'selected' : ''}>Auto (best alternative synced model)</option>` +
        `<option value="none" ${settings.fallbackModel === 'none' ? 'selected' : ''}>None (stay on primary model only)</option>` +
        models.map((m) => `<option value="${escapeHtml(m.id)}" ${m.id === settings.fallbackModel ? 'selected' : ''}>${escapeHtml(m.displayName || m.id)} (${escapeHtml(m.id)})</option>`).join('');

      telemetry.model = getActiveModelId();
      updateTelemetryUI();
    }

    function updateTokenPresetHighlight() {
      const val = getEffectiveMaxOutputTokens();
      $('lbl-tokens-fmt').textContent = val.toLocaleString();
      document.querySelectorAll('#token-presets .preset-chip').forEach((c) => {
        c.classList.toggle('active', Number(c.dataset.tok) === val);
      });
    }

    function renderSettingsControls() {
      document.querySelectorAll('#rotation-mode button').forEach((b) => b.classList.toggle('active', b.dataset.rot === settings.rotationMode));
      $('custom-model-input').value = settings.customModel || '';
      $('sel-thinking').value = settings.thinkingLevel || 'default';
      $('inp-max-tokens').value = getEffectiveMaxOutputTokens();
      updateTokenPresetHighlight();
      $('chk-all-models').checked = !!settings.showAllModels;
      $('rng-retries').value = settings.maxRetryRounds || 3; $('lbl-retries').textContent = settings.maxRetryRounds || 3;
      $('rng-cont').value = settings.maxContinuations || 4; $('lbl-cont').textContent = settings.maxContinuations || 4;
      $('rng-pacing').value = settings.pacingMs; $('lbl-pacing').textContent = `${settings.pacingMs} ms`;
      $('rng-timeout').value = settings.reqTimeoutSec || 90; $('lbl-timeout').textContent = `${settings.reqTimeoutSec || 90} s`;
      $('rng-temp').value = settings.temperature; $('lbl-temp').textContent = Number(settings.temperature).toFixed(2);
      $('sel-anim').value = settings.animStyle;
      $('sel-env').value = settings.envPreset;
      $('sel-img-res').value = String(settings.imgMaxSize);
      $('chk-autofix').checked = !!settings.autoFix;
      $('chk-autocont').checked = settings.autoContinue !== false;
      $('chk-low-gpu').checked = !!settings.lowEndGpu;
      renderKeyList();
      renderModelSelect();
      if (settings.models.length > 0) $('models-meta').textContent = `${settings.models.length} live models cached. Tap sync icon to refresh.`;
      telemetry.thinking = settings.thinkingLevel || 'default';
      telemetry.maxTok = getEffectiveMaxOutputTokens();
      updateTelemetryUI();
    }

    // ---------------------------------------------------------
    // Collapsible Settings Cards (independent of Mode 1 settings)
    // ---------------------------------------------------------
    const COLLAPSED_CARDS_KEY = 'vynara_pro_settings_collapsed_v1';
    let collapsedCardsMap = {};
    try { collapsedCardsMap = JSON.parse(localStorage.getItem(COLLAPSED_CARDS_KEY) || '{}') || {}; }
    catch { collapsedCardsMap = {}; }

    function applySettingsCardState(card, collapsed) {
      if (!card) return;
      card.classList.toggle('collapsed', !!collapsed);
      const btn = card.querySelector('.card-collapse-btn');
      if (btn) {
        btn.setAttribute('aria-expanded', String(!collapsed));
        const title = card.querySelector('.card-title')?.textContent?.trim() || 'section';
        btn.setAttribute('aria-label', `${collapsed ? 'Expand' : 'Collapse'} ${title}`);
      }
    }

    function setSettingsCardExpanded(cardId, expanded) {
      const card = document.querySelector(`.card.collapsible[data-card-id="${cardId}"]`);
      if (!card) return;
      collapsedCardsMap[cardId] = !expanded;
      applySettingsCardState(card, !expanded);
      try { localStorage.setItem(COLLAPSED_CARDS_KEY, JSON.stringify(collapsedCardsMap)); } catch {}
    }

    document.querySelectorAll('.card.collapsible').forEach((card) => {
      const cardId = card.dataset.cardId;
      if (!cardId) return;
      applySettingsCardState(card, !!collapsedCardsMap[cardId]);
      const head = card.querySelector('.card-head');
      const collapseBtn = card.querySelector('.card-collapse-btn');
      if (collapseBtn) {
        collapseBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          setSettingsCardExpanded(cardId, card.classList.contains('collapsed'));
        });
      }
      if (head) {
        head.addEventListener('click', (e) => {
          if (e.target.closest('.card-head-actions') && !e.target.closest('.card-collapse-btn')) return;
          setSettingsCardExpanded(cardId, card.classList.contains('collapsed'));
        });
      }
    });

    // ---------------------------------------------------------
    // Navigation & Mode Helpers
    // ---------------------------------------------------------
    function switchTab(tabName) {
      document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabName}`));
      if (tabName === 'builder') {
        setTimeout(() => { resizeRenderer(); autoResizePrompt(); }, 20);
      }
    }

    function setBuildMode(mode) {
      buildMode = mode;
      $('mode-new').classList.toggle('active', mode === 'new');
      $('mode-refine').classList.toggle('active', mode === 'refine');
      promptInput.placeholder = mode === 'refine' ? 'Add details or modify the current 3D model…' : 'Describe a 3D model or attach an image…';
      autoResizePrompt();
    }

    // Measure wrapped placeholder accurately on cold start across all WebView versions
    let promptMirror = null;
    function measurePromptPlaceholderHeight() {
      const w = promptInput.clientWidth;
      if (!w) return 0;
      if (!promptMirror) {
        promptMirror = document.createElement('div');
        promptMirror.setAttribute('aria-hidden', 'true');
        promptMirror.style.cssText = 'position:fixed;left:-9999px;top:-9999px;visibility:hidden;pointer-events:none;white-space:pre-wrap;word-wrap:break-word;overflow-wrap:break-word;box-sizing:border-box;';
        document.body.appendChild(promptMirror);
      }
      const cs = window.getComputedStyle(promptInput);
      promptMirror.style.width = `${w}px`;
      promptMirror.style.fontFamily = cs.fontFamily;
      promptMirror.style.fontSize = cs.fontSize;
      promptMirror.style.fontWeight = cs.fontWeight;
      promptMirror.style.lineHeight = cs.lineHeight;
      promptMirror.style.letterSpacing = cs.letterSpacing;
      promptMirror.style.paddingTop = cs.paddingTop;
      promptMirror.style.paddingRight = cs.paddingRight;
      promptMirror.style.paddingBottom = cs.paddingBottom;
      promptMirror.style.paddingLeft = cs.paddingLeft;
      promptMirror.textContent = promptInput.placeholder || '';
      return Math.ceil(promptMirror.getBoundingClientRect().height);
    }

    function autoResizePrompt() {
      if (!promptInput) return;
      promptInput.style.height = 'auto';
      const minH = 40;
      const maxH = 112;
      let targetH = promptInput.scrollHeight;
      if (!promptInput.value) {
        targetH = Math.max(targetH, measurePromptPlaceholderHeight());
      }
      const clamped = Math.max(minH, Math.min(targetH, maxH));
      promptInput.style.height = `${clamped}px`;
      promptInput.style.overflowY = targetH > maxH ? 'auto' : 'hidden';
    }

    // ---------------------------------------------------------
    // Event Wiring
    // ---------------------------------------------------------
    document.querySelectorAll('.nav-btn').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
    $('btn-goto-settings').addEventListener('click', () => {
      switchTab('settings');
      setSettingsCardExpanded('card-keys', true);
      setTimeout(() => $('api-key-input').focus(), 200);
    });
    document.querySelectorAll('.sample-chip').forEach((chip) => chip.addEventListener('click', () => {
      promptInput.value = chip.dataset.prompt; autoResizePrompt(); setBuildMode('new'); startLiveBuild();
    }));

    $('mode-new').addEventListener('click', () => setBuildMode('new'));
    $('mode-refine').addEventListener('click', () => setBuildMode('refine'));

    promptInput.addEventListener('input', autoResizePrompt);
    promptInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !isMobile) { e.preventDefault(); startLiveBuild(); } });
    promptInput.addEventListener('paste', (e) => {
      for (const it of (e.clipboardData?.items || [])) {
        if (it.type.startsWith('image/')) { const f = it.getAsFile(); if (f) processReferenceImage(f); break; }
      }
    });

    $('btn-send').addEventListener('click', () => startLiveBuild());
    hudResumeBtn.addEventListener('click', resumeIncompleteBuild);
    btnResumeCode.addEventListener('click', () => { switchTab('builder'); resumeIncompleteBuild(); });
    $('btn-upload-img').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', (e) => { if (e.target.files?.[0]) processReferenceImage(e.target.files[0]); });
    $('btn-remove-img').addEventListener('click', clearReferenceImage);

    const builderTab = $('tab-builder'), dropOverlay = $('drop-overlay');
    let dragDepth = 0;
    builderTab.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); dragDepth++; dropOverlay.classList.add('show'); } });
    builderTab.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
    builderTab.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (dragDepth === 0) dropOverlay.classList.remove('show'); });
    builderTab.addEventListener('drop', (e) => {
      e.preventDefault(); dragDepth = 0; dropOverlay.classList.remove('show');
      if (e.dataTransfer?.files?.[0]) processReferenceImage(e.dataTransfer.files[0]);
    });

    $('btn-reset-cam').addEventListener('click', () => { userMovedCamera = false; frameObject(buildRoot, false); });
    $('btn-autorotate').addEventListener('click', (e) => {
      controls.autoRotate = !controls.autoRotate; controls.autoRotateSpeed = 1.6;
      e.currentTarget.classList.toggle('active', controls.autoRotate);
    });
    $('btn-export-top').addEventListener('click', exportGLB);
    $('btn-export-glb').addEventListener('click', exportGLB);
    $('btn-wireframe').addEventListener('click', (e) => {
      wireframeEnabled = !wireframeEnabled;
      e.currentTarget.classList.toggle('active', wireframeEnabled);
      applyWireframeToScene(wireframeEnabled);
      toast(wireframeEnabled ? 'Wireframe mesh ON' : 'Wireframe mesh OFF', 'info', 1600);
    });
    $('btn-grid').addEventListener('click', (e) => {
      gridVisible = !gridVisible; gridHelper.visible = gridVisible;
      e.currentTarget.classList.toggle('active', gridVisible);
      toast(gridVisible ? 'Floor grid ON' : 'Floor grid OFF', 'info', 1600);
    });
    $('btn-toggle-stream').addEventListener('click', (e) => {
      e.currentTarget.classList.toggle('active', miniStream.classList.toggle('show'));
    });
    $('btn-replay-rail').addEventListener('click', () => replayStepsLive());
    $('btn-replay-code').addEventListener('click', () => replayStepsLive());
    $('btn-clear-scene').addEventListener('click', () => { clearAllBuild(); setBuildMode('new'); toast('Scene cleared', 'info', 1800); });
    $('btn-copy-code').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(executedSteps.map((s) => `// @step: ${s.title}\n${s.code}\n// @end`).join('\n\n') || rawStreamText); toast('Copied!', 'ok', 2000); }
      catch { toast('Copy blocked by browser.', 'warn'); }
    });
    $('btn-run-editor').addEventListener('click', runEditorCode);
    btnAutofix.addEventListener('click', () => { switchTab('builder'); resumeIncompleteBuild(); });

    $('btn-toggle-key-vis').addEventListener('click', () => {
      const inp = $('api-key-input');
      inp.type = inp.type === 'password' ? 'text' : 'password';
    });
    $('btn-add-key').addEventListener('click', () => {
      const raw = $('api-key-input').value.trim(), labelBase = $('api-key-label').value.trim();
      if (!raw) { toast('Enter an API key first.', 'warn'); return; }
      const tokens = raw.split(/[\s,;]+/).map((t) => t.trim()).filter((t) => t.length >= 16);
      if (tokens.length === 0) { toast('Invalid API key format.', 'warn'); return; }
      let added = 0;
      for (const tok of tokens) {
        if (settings.keys.some((k) => k.key === tok)) continue;
        settings.keys.push({
          id: `k_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          key: tok,
          label: labelBase ? (tokens.length > 1 ? `${labelBase} ${added + 1}` : labelBase) : `Key ${settings.keys.length + 1}`,
          status: 'ok', uses: 0, lastError: ''
        });
        added++;
      }
      $('api-key-input').value = ''; $('api-key-label').value = '';
      saveSettings(); renderKeyList();
      if (added > 0) {
        addLog('SYS', `Added ${added} API key(s) (total ${settings.keys.length}).`);
        toast(`Added ${added} API key${added > 1 ? 's' : ''}!`, 'ok');
        if (settings.models.length === 0) fetchLiveModels(true);
      } else {
        toast('Key already exists in your pool.', 'info');
      }
    });
    $('btn-cycle-key').addEventListener('click', () => {
      if (settings.keys.length < 2) { toast('Add at least 2 keys to circle between them.', 'warn'); return; }
      settings.activeKeyIndex = (settings.activeKeyIndex + 1) % settings.keys.length;
      saveSettings(); renderKeyList();
      addLog('SYS', `Manually cycled to Key #${settings.activeKeyIndex + 1}.`);
      toast(`Cycled to Key #${settings.activeKeyIndex + 1}`, 'ok', 1800);
    });
    document.querySelectorAll('#rotation-mode button').forEach((btn) => btn.addEventListener('click', () => {
      settings.rotationMode = btn.dataset.rot; saveSettings(); renderSettingsControls();
      addLog('SYS', `Key rotation mode: ${settings.rotationMode}.`);
    }));

    $('btn-fetch-models').addEventListener('click', () => fetchLiveModels(false));
    $('model-select').addEventListener('change', (e) => {
      settings.selectedModel = e.target.value; telemetry.model = getActiveModelId();
      saveSettings(); updateTelemetryUI(); addLog('SYS', `Primary model: ${settings.selectedModel}`);
      toast(`Primary: ${e.target.value}`, 'info', 1800);
    });
    $('fallback-model-select').addEventListener('change', (e) => {
      settings.fallbackModel = e.target.value; saveSettings();
      addLog('SYS', `Fallback model: ${settings.fallbackModel}`);
      toast(`Fallback: ${e.target.value}`, 'info', 1800);
    });
    $('custom-model-input').addEventListener('input', (e) => {
      settings.customModel = e.target.value.trim(); telemetry.model = getActiveModelId();
      saveSettings(); updateTelemetryUI();
    });

    // Thinking Level dropdown
    $('sel-thinking').addEventListener('change', (e) => {
      settings.thinkingLevel = e.target.value;
      telemetry.thinking = settings.thinkingLevel;
      saveSettings(); updateTelemetryUI();
      addLog('SYS', `Thinking level set to: ${settings.thinkingLevel}`);
      toast(`Thinking: ${e.target.options[e.target.selectedIndex].text}`, 'info', 1800);
    });

    // Output Length numeric input + presets
    $('inp-max-tokens').addEventListener('change', (e) => {
      const clamped = clampMaxTokens(e.target.value);
      e.target.value = clamped;
      settings.maxOutputTokens = clamped;
      telemetry.maxTok = clamped;
      saveSettings(); updateTokenPresetHighlight(); updateTelemetryUI();
      addLog('SYS', `Output length (maxOutputTokens) set to ${clamped.toLocaleString()}`);
    });
    $('inp-max-tokens').addEventListener('input', (e) => {
      const raw = Number(e.target.value);
      if (raw >= 1024 && raw <= 1048576) {
        settings.maxOutputTokens = Math.round(raw);
        telemetry.maxTok = settings.maxOutputTokens;
        saveSettings(); updateTokenPresetHighlight(); updateTelemetryUI();
      }
    });
    $('token-presets').addEventListener('click', (e) => {
      const chip = e.target.closest('button[data-tok]'); if (!chip) return;
      const val = clampMaxTokens(chip.dataset.tok);
      settings.maxOutputTokens = val;
      $('inp-max-tokens').value = val;
      telemetry.maxTok = val;
      saveSettings(); updateTokenPresetHighlight(); updateTelemetryUI();
      addLog('SYS', `Output length preset: ${val.toLocaleString()}`);
      toast(`Output length: ${val.toLocaleString()} tokens`, 'info', 1600);
    });

    $('chk-all-models').addEventListener('change', (e) => { settings.showAllModels = e.target.checked; saveSettings(); renderModelSelect(); });
    $('rng-retries').addEventListener('input', (e) => { settings.maxRetryRounds = Number(e.target.value); $('lbl-retries').textContent = settings.maxRetryRounds; saveSettings(); });
    $('rng-cont').addEventListener('input', (e) => { settings.maxContinuations = Number(e.target.value); $('lbl-cont').textContent = settings.maxContinuations; saveSettings(); });
    $('rng-pacing').addEventListener('input', (e) => { settings.pacingMs = Number(e.target.value); $('lbl-pacing').textContent = `${settings.pacingMs} ms`; saveSettings(); });
    $('rng-timeout').addEventListener('input', (e) => { settings.reqTimeoutSec = Number(e.target.value); $('lbl-timeout').textContent = `${settings.reqTimeoutSec} s`; saveSettings(); });
    $('rng-temp').addEventListener('input', (e) => { settings.temperature = Number(e.target.value); $('lbl-temp').textContent = settings.temperature.toFixed(2); saveSettings(); });
    $('sel-anim').addEventListener('change', (e) => { settings.animStyle = e.target.value; saveSettings(); });
    $('sel-env').addEventListener('change', (e) => { settings.envPreset = e.target.value; applyEnvironmentPreset(settings.envPreset); saveSettings(); });
    $('sel-img-res').addEventListener('change', (e) => { settings.imgMaxSize = Number(e.target.value); saveSettings(); });
    $('chk-autofix').addEventListener('change', (e) => { settings.autoFix = e.target.checked; saveSettings(); });
    $('chk-autocont').addEventListener('change', (e) => { settings.autoContinue = e.target.checked; saveSettings(); });

    $('btn-reset-all').addEventListener('click', () => {
      if (!confirm('Clear all saved API keys, cached models, and settings from this browser?')) return;
      localStorage.removeItem(STORAGE_KEY);
      settings = defaultSettings();
      applyEnvironmentPreset(settings.envPreset);
      renderSettingsControls();
      clearAllBuild();
      toast('All saved data cleared.', 'info');
    });


    $('chk-low-gpu').addEventListener('change', (e) => {
      settings.lowEndGpu = e.target.checked;
      saveSettings();
      applyGpuMode(settings.lowEndGpu);
      addLog('SYS', `Low-End GPU Mode: ${settings.lowEndGpu ? 'ON (1.5x, shadows off)' : 'OFF (full quality)'}`);
      toast(settings.lowEndGpu ? 'Low-End GPU Mode enabled' : 'Full GPU quality restored', 'info', 2000);
    });

    $('btn-nav-help')?.addEventListener('click', () => {
      if (window.VynaraNative && typeof window.VynaraNative.openHelp === 'function') {
        window.VynaraNative.openHelp();
      } else {
        toast('Open Vynara Pro on Android for Help Guide & Contact Us.', 'info', 2600);
      }
    });

    // Mode 2 & Mode 3 shared bridge called by Kotlin BuildStepQueue (does not touch Mode 1 API logic)
    let bridgeRunning = false;
    let bridgeDomainCached = '';
    let bridgePreClientIdCached = '';
    let bridgePreRedirectUriCached = '';

    window.__vynaraMcpBridge = {
      getContract() {
        return {
          contract: SYSTEM_INSTRUCTION,
          stateSummary: inspectStateSummary(procState),
          bounds: getSceneBoxSummary(),
          stepCount: executedSteps.length
        };
      },
      clearScene() {
        clearAllBuild();
        return { ok: true, stepCount: 0, meshes: 0 };
      },
      async runStep(title, code) {
        const cleanTitle = String(title || '').trim() || `Step ${executedSteps.length + 1}`;
        const cleanCode = sanitizeStepCode(String(code || ''));
        const stepObj = {
          id: `mcp_${Date.now()}_${executedSteps.length}`,
          title: cleanTitle,
          code: cleanCode,
          status: 'running',
          error: '',
          meshesAdded: 0,
          ms: 0
        };
        executedSteps.push(stepObj);
        const ok = await executeProceduralStep(stepObj, Math.min(Number(settings.pacingMs) || 250, 400), true, true);
        if (ok) {
          codeEditorEl.value = executedSteps.map((s) => `// @step: ${s.title}\n${s.code}\n// @end`).join('\n\n');
        }
        return {
          ok,
          meshesAdded: stepObj.meshesAdded || 0,
          bounds: getSceneBoxSummary(),
          stateSummary: inspectStateSummary(procState),
          error: stepObj.error || ''
        };
      },
      finishBuild() {
        snapAllAnimations();
        if (buildRoot.children.length > 0) {
          userMovedCamera = false;
          frameObject(buildRoot, false);
        }
        const st = computeSceneStats();
        setStatus('Build Complete', 'ok');
        updateEmptyState();
        updateSceneMetrics();
        return { ok: true, steps: executedSteps.length, meshes: st.meshes, tris: st.tris };
      },
      switchTab(tabName) {
        if (tabName === 'builder' || tabName === 'code' || tabName === 'settings') {
          switchTab(tabName);
        }
      },
      closeOverlayIfOpen() {
        if (typeof logOverlayOpen !== 'undefined' && logOverlayOpen) {
          minimizeLogOverlay();
          return true;
        }
        return false;
      }
    };

    window.__vynaraOnBridgeStatus = function (st) {
      if (!st) return;
      bridgeRunning = !!st.running;
      if (st.lastLog && st.lastLog !== window.__vynaraLastBridgeLog) {
        window.__vynaraLastBridgeLog = st.lastLog;
        addLog(/error|failed|warn|stopped/i.test((st.phase || '') + ' ' + st.lastLog) ? 'WARN' : 'NET', `Mode 2 [${st.phase || 'Bridge'}]: ${st.lastLog}`);
      }
      const statusLine = $('mcp-status-line');
      const statusPill = $('mcp-status-pill');
      const lastLogEl = $('mcp-last-log');
      const toggleBtn = $('btn-mcp-toggle');
      if (statusLine) statusLine.textContent = `Status: ${st.phase || (st.running ? 'Running' : 'Stopped')}${st.pendingCount > 0 ? ` · ${st.pendingCount} queued` : ''}`;
      if (statusPill) {
        statusPill.textContent = st.running ? 'Active' : 'Offline';
        statusPill.className = `key-status ${st.running ? '' : 'limited'}`;
      }
      if (lastLogEl) lastLogEl.textContent = st.lastLog || 'Idle';
      if (toggleBtn) {
        toggleBtn.textContent = st.running ? 'Stop Tasks Bridge' : 'Start Tasks Bridge';
        toggleBtn.className = st.running ? 'btn btn-danger' : 'btn btn-primary';
      }

      const appfnText = $('appfn-status-text');
      const appfnChk = $('chk-appfn-enabled');
      if (appfnText && appfnChk) {
        if (st.appFunctionsSupported) {
          appfnText.textContent = st.appFunctionsEnabled ? 'Active on Android 16+' : 'Disabled by user (Android 16+)';
          appfnChk.disabled = false;
          appfnChk.checked = !!st.appFunctionsEnabled;
        } else {
          appfnText.textContent = 'Requires Android 16+ (API 36+) — use Mode 1 or Mode 2';
          appfnChk.disabled = true;
          appfnChk.checked = false;
        }
      }
    };

    function refreshNativeBridgeConfig() {
      if (!window.VynaraNative?.getBridgePublicConfig) {
        const appfnText = $('appfn-status-text');
        if (appfnText) appfnText.textContent = 'Open in Vynara Pro Android app';
        return;
      }
      try {
        const cfg = JSON.parse(window.VynaraNative.getBridgePublicConfig() || '{}');
        bridgeDomainCached = cfg.domain || '';
        bridgePreClientIdCached = cfg.preClientId || '';
        bridgePreRedirectUriCached = cfg.preRedirectUri || '';
        $('mcp-ngrok-domain').value = cfg.domain || '';
        $('mcp-client-id').value = cfg.preClientId || '';
        $('mcp-redirect-uri').value = cfg.preRedirectUri || '';
        $('mcp-ngrok-token').placeholder = cfg.hasToken ? 'Token saved (leave blank to keep)' : 'Enter your ngrok authtoken';
        $('mcp-pin').placeholder = cfg.hasPin ? 'PIN saved (leave blank to keep)' : 'Create 4+ digit approval PIN';
        $('mcp-client-secret').placeholder = cfg.hasPreClientSecret ? 'Secret saved (leave blank to keep)' : 'Optional client secret';
        if (window.VynaraNative.getDeviceBridgeStatus) {
          window.__vynaraOnBridgeStatus(JSON.parse(window.VynaraNative.getDeviceBridgeStatus() || '{}'));
        }
      } catch (e) {
        addLog('WARN', `Bridge config read warning: ${e.message}`);
      }
    }

    function saveBridgeConfigFromInputs(silent = false) {
      if (!window.VynaraNative?.saveBridgeConfig) {
        if (!silent) toast('Available inside Vynara Pro Android app.', 'warn');
        return false;
      }
      const payload = {
        ngrokToken: $('mcp-ngrok-token').value.trim(),
        domain: $('mcp-ngrok-domain').value.trim(),
        pin: $('mcp-pin').value.trim(),
        preClientId: $('mcp-client-id').value.trim(),
        preClientSecret: $('mcp-client-secret').value.trim(),
        preRedirectUri: $('mcp-redirect-uri').value.trim()
      };
      const res = JSON.parse(window.VynaraNative.saveBridgeConfig(JSON.stringify(payload)) || '{}');
      if (res.ok) {
        $('mcp-ngrok-token').value = '';
        $('mcp-pin').value = '';
        $('mcp-client-secret').value = '';
        refreshNativeBridgeConfig();
        if (!silent) toast(res.message || 'Saved securely.', 'ok', 2500);
        return true;
      }
      toast(res.message || 'Invalid configuration.', 'err', 3500);
      return false;
    }

    $('btn-mcp-save')?.addEventListener('click', () => {
      saveBridgeConfigFromInputs(false);
    });

    $('btn-mcp-toggle')?.addEventListener('click', () => {
      if (!window.VynaraNative) { toast('Available inside Vynara Pro Android app.', 'warn'); return; }
      if (bridgeRunning) {
        window.VynaraNative.stopBridge();
      } else {
        const hasUnsaved =
          $('mcp-ngrok-token').value.trim().length > 0 ||
          $('mcp-pin').value.trim().length > 0 ||
          $('mcp-client-secret').value.trim().length > 0 ||
          $('mcp-ngrok-domain').value.trim() !== bridgeDomainCached ||
          $('mcp-client-id').value.trim() !== bridgePreClientIdCached ||
          $('mcp-redirect-uri').value.trim() !== bridgePreRedirectUriCached;
        if (hasUnsaved && !saveBridgeConfigFromInputs(true)) return;
        window.VynaraNative.startBridge();
      }
    });

    $('btn-mcp-copy-url')?.addEventListener('click', async () => {
      const dom = ($('mcp-ngrok-domain').value.trim() || bridgeDomainCached).replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
      if (!dom) { toast('Enter and save your static ngrok domain first.', 'warn'); return; }
      const url = `https://${dom}/mcp`;
      try { await navigator.clipboard.writeText(url); toast(`Copied ${url}`, 'ok', 2400); }
      catch { toast(url, 'info', 4000); }
    });

    $('btn-mcp-battery')?.addEventListener('click', () => {
      if (window.VynaraNative?.requestIgnoreBatteryOptimizations) {
        window.VynaraNative.requestIgnoreBatteryOptimizations();
      } else {
        toast('Available on Android devices.', 'info');
      }
    });

    $('btn-mcp-clear')?.addEventListener('click', () => {
      if (!window.VynaraNative?.clearBridgeSecrets) return;
      if (!confirm('Clear stored ngrok token, PIN, and OAuth secrets from encrypted storage?')) return;
      const res = JSON.parse(window.VynaraNative.clearBridgeSecrets() || '{}');
      refreshNativeBridgeConfig();
      toast(res.message || 'Cleared.', 'info', 2200);
    });

    $('chk-appfn-enabled')?.addEventListener('change', (e) => {
      if (window.VynaraNative?.setAppFunctionsEnabled) {
        window.VynaraNative.setAppFunctionsEnabled(!!e.target.checked);
      }
    });

    // Init
    window.addEventListener('resize', autoResizePrompt);
    applyGpuMode(!!settings.lowEndGpu);
    refreshNativeBridgeConfig();
    renderSettingsControls();
    updateEmptyState();
    updateSceneMetrics();
    telemetry.model = getActiveModelId();
    updateTelemetryUI();
    autoResizePrompt();
    requestAnimationFrame(autoResizePrompt);
    setTimeout(autoResizePrompt, 120);
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(autoResizePrompt).catch(() => {});
    }
