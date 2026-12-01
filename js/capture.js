/* TUG-IMU · captura de sinal bruto do IMU (modo laboratório)
   Grava ~40 s de amostras e envia para o servidor local (POST /capture). */
(function () {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 8 passos de 5 s: começa em pé e termina em pé, com 3 ciclos sentar/levantar
  const SCHEDULE = [
    { d: 5, label: 'Em pé, parado', sub: 'Fique em pé e não se mexa' },
    { d: 5, label: 'Sente-se', sub: 'Sente na cadeira e fique parado' },
    { d: 5, label: 'Levante-se', sub: 'Levante e fique parado' },
    { d: 5, label: 'Sente-se', sub: 'Sente na cadeira e fique parado' },
    { d: 5, label: 'Levante-se', sub: 'Levante e fique parado' },
    { d: 5, label: 'Sente-se', sub: 'Sente na cadeira e fique parado' },
    { d: 5, label: 'Levante-se', sub: 'Levante e fique parado' },
    { d: 5, label: 'Em pé, parado', sub: 'Fique em pé e não se mexa' },
  ];

  const state = {
    hub: null,
    recording: false,
    samples: [],
    steps: [],
    t0: 0,
    wakeLock: null,
    audio: null,
  };

  /* --------------------------------------------------------------- áudio */
  function audioCtx() {
    if (!state.audio) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) state.audio = new Ctx();
    }
    return state.audio;
  }
  function beep(freq, dur, vol) {
    const ctx = audioCtx();
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'sine';
    o.frequency.value = freq || 660;
    const t = ctx.currentTime;
    const peak = vol == null ? 0.1 : vol;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + (dur || 0.1));
    o.connect(g).connect(ctx.destination);
    o.start(t);
    o.stop(t + (dur || 0.1) + 0.03);
  }
  function vibrate(ms) {
    if (navigator.vibrate) {
      try {
        navigator.vibrate(ms);
      } catch (e) {}
    }
  }

  /* -------------------------------------------------------------- display */
  function setStep(label, sub) {
    $('#step').textContent = label;
    $('#stepSub').textContent = sub || '';
  }
  function setStatus(msg) {
    $('#status').textContent = msg || '';
  }
  function updateCounters() {
    const n = state.samples.length;
    $('#nSamples').textContent = String(n);
    const hz = state.hub && state.hub.hz ? Math.round(state.hub.hz) : 0;
    $('#hz').textContent = hz ? String(hz) : '—';
    const el = state.t0 ? (performance.now() - state.t0) / 1000 : 0;
    $('#elapsed').textContent = el.toFixed(1).replace('.', ',');
  }
  function renderPills() {
    const d = window.SensorHub ? window.SensorHub.diagnostics() : {};
    const st = state.hub ? state.hub.status() : null;
    const parts = [];
    parts.push(
      '<span class="pill ' + (d.secure ? 'ok' : 'bad') + '">' + (d.secure ? 'contexto seguro' : 'HTTP inseguro') + '</span>'
    );
    if (st && st.running) {
      parts.push('<span class="pill ok">' + (st.mode === 'generic' ? 'IMU' : 'movimento') + ' ' + (st.hz || 0) + ' Hz</span>');
    } else {
      parts.push('<span class="pill">sensor parado</span>');
    }
    $('#pills').innerHTML = parts.join('');
  }

  /* ------------------------------------------------------------- wake lock */
  async function requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
      state.wakeLock = await navigator.wakeLock.request('screen');
    } catch (e) {}
  }
  function releaseWakeLock() {
    if (state.wakeLock) {
      try {
        state.wakeLock.release();
      } catch (e) {}
      state.wakeLock = null;
    }
  }

  /* --------------------------------------------------------------- captura */
  async function runCapture() {
    if (state.recording) return;
    state.recording = true;
    $('#btnStart').disabled = true;
    $('#btnDownload').disabled = true;
    state.samples = [];
    state.steps = [];
    setStatus('');

    state.hub = new window.SensorHub();
    state.hub.onSample = (s) => {
      if (state.recording) state.samples.push(s);
    };
    state.hub.onStatus = () => renderPills();

    try {
      await state.hub.start();
    } catch (e) {
      state.recording = false;
      $('#btnStart').disabled = false;
      setStep('Falhou', 'Sensores indisponíveis');
      setStatus((e && e.message) || String(e));
      renderPills();
      return;
    }
    renderPills();
    await requestWakeLock();
    audioCtx();

    // contagem inicial
    for (let i = 3; i > 0; i--) {
      $('#count').textContent = String(i);
      beep(600, 0.08, 0.08);
      await sleep(1000);
    }
    $('#count').textContent = '';
    beep(940, 0.2, 0.14);

    state.t0 = performance.now();
    const total = SCHEDULE.reduce((a, s) => a + s.d, 0);

    for (const st of SCHEDULE) {
      state.steps.push({ t: performance.now() - state.t0, label: st.label });
      setStep(st.label, st.sub);
      beep(880, 0.16, 0.12);
      vibrate(90);
      const start = performance.now();
      while (performance.now() - start < st.d * 1000) {
        updateCounters();
        $('#bar').style.width = Math.min(100, ((performance.now() - state.t0) / (total * 1000)) * 100).toFixed(1) + '%';
        await sleep(100);
      }
    }

    state.recording = false;
    try {
      state.hub.stop();
    } catch (e) {}
    releaseWakeLock();
    renderPills();
    beep(1180, 0.3, 0.16);
    setStep('Captura concluída', 'Enviando para o computador…');
    updateCounters();
    await send();
  }

  function buildPayload() {
    const hz = (state.hub && state.hub.hz) || 0;
    const stamp = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const name =
      'chest_' +
      stamp.getFullYear() +
      p(stamp.getMonth() + 1) +
      p(stamp.getDate()) +
      '_' +
      p(stamp.getHours()) +
      p(stamp.getMinutes()) +
      p(stamp.getSeconds());
    return {
      name,
      createdAt: stamp.toISOString(),
      placement: 'chest',
      hz: Math.round(hz * 10) / 10,
      userAgent: navigator.userAgent,
      secure: !!window.isSecureContext,
      schedule: state.steps,
      samples: state.samples,
    };
  }

  async function send() {
    const payload = buildPayload();
    $('#btnDownload').disabled = false;
    state.lastPayload = payload;
    setStatus('Enviando ' + payload.samples.length + ' amostras…');
    try {
      const res = await fetch('capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      setStatus('Enviado: ' + j.file);
      setStep('Pronto', 'Dados salvos no computador');
    } catch (e) {
      setStatus('Falha ao enviar (' + (e && e.message ? e.message : e) + '). Use "Baixar JSON".');
      setStep('Captura concluída', 'Baixe o JSON manualmente');
    }
  }

  function downloadJson() {
    if (!state.lastPayload) return;
    const blob = new Blob([JSON.stringify(state.lastPayload)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = state.lastPayload.name + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function init() {
    $('#btnStart').addEventListener('click', () => {
      audioCtx();
      runCapture();
    });
    $('#btnDownload').addEventListener('click', downloadJson);
    renderPills();
    updateCounters();
    setInterval(() => {
      if (state.recording) updateCounters();
    }, 250);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
