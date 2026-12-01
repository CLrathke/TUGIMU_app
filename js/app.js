/* =========================================================================
   TUG-IMU · interface e orquestração
   ========================================================================= */
(function () {
  'use strict';

  const C = window.TUGCore;
  const $ = (sel, el) => (el || document).querySelector(sel);
  const $$ = (sel, el) => Array.from((el || document).querySelectorAll(sel));

  const LS_CALIB = 'tug.calib.v2';
  const LS_TRIALS = 'tug.trials.v1';
  const LS_VOICE = 'tug.voice.v1';

  // 7 etapas × 5 s: começa e termina em pé, com 3 ciclos sentar/levantar
  const CAL_STEP_MS = 5000;
  const CAL_STEPS = [
    { pose: 'stand', label: 'Em pé', cue: 'Fique em pé, parado.', say: 'Fique em pé, em frente à cadeira, sem se mexer.' },
    { pose: 'sit', label: 'Sentar', cue: 'Sente-se e fique parado.', say: 'Sente-se na cadeira e fique parado.' },
    { pose: 'stand', label: 'Levantar', cue: 'Levante-se e fique parado.', say: 'Levante-se e fique parado.' },
    { pose: 'sit', label: 'Sentar', cue: 'Sente-se de novo.', say: 'Sente-se novamente e fique parado.' },
    { pose: 'stand', label: 'Levantar', cue: 'Levante-se de novo.', say: 'Levante-se novamente e fique parado.' },
    { pose: 'sit', label: 'Sentar', cue: 'Última vez sentado.', say: 'Sente-se pela última vez e fique parado.' },
    { pose: 'stand', label: 'Em pé', cue: 'Termine em pé, parado.', say: 'Levante-se e termine em pé, parado.' },
  ];

  const PHASE_COLORS = {
    reaction: '#4c5d67',
    sitToStand: '#f7b955',
    walkOut: '#5db2ff',
    turn: '#b08cff',
    walkBack: '#3dd6a9',
    sitDown: '#ff9f6f',
  };
  const PLACE_LABEL = { chest: 'peito / esterno' };
  const PHASE_UI = {
    READY: ['sit', 'Pronto'],
    SITTING: ['sit', 'Sentado'],
    STANDING: ['stand', 'Levantando'],
    WALKING_OUT: ['walk', 'Ida'],
    TURNING: ['turn', 'Giro'],
    WALKING_BACK: ['walk', 'Volta'],
    DONE: ['done', 'Concluído'],
  };

  const state = {
    hub: null,
    pipeline: null,
    detector: null,
    running: false,
    finishing: false,
    finished: false,
    finishTimer: null,
    calibRunning: false,
    calibMemory: {},
    calibSamples: [],
    calibPhases: [],
    calibBackup: null,
    demo: false,
    trial: null,
    lastSampleT: null,
    buffer: [],
    curve: [],
    events: [],
    summary: null,
    saved: false,
    wakeLock: null,
    audio: null,
    raf: 0,
    lastPreviewAt: 0,
    view: 'home',
    preparing: false,
    seqId: 0,
  };

  /* ------------------------------------------------------------------ util */
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  function fmt(v, d) {
    if (v == null || !isFinite(v)) return '—';
    return Number(v).toFixed(d == null ? 2 : d).replace('.', ',');
  }
  function fmtTimer(s) {
    return (s < 0 ? 0 : s).toFixed(2).replace('.', ',') + '<span>s</span>';
  }
  function fmtDate(iso) {
    if (!iso) return '—';
    try {
      return new Date(iso).toLocaleString('pt-BR', {
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch (e) {
      return iso;
    }
  }
  function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes());
  }
  function csvNum(v, d) {
    if (v == null || !isFinite(v)) return '';
    return Number(v).toFixed(d == null ? 3 : d).replace('.', ',');
  }
  function toast(msg, ms) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), ms || 3200);
  }
  function vibrate(ms) {
    if (navigator.vibrate) {
      try {
        navigator.vibrate(ms);
      } catch (e) {}
    }
  }
  function audioCtx() {
    if (!state.audio) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) state.audio = new Ctx();
    }
    return state.audio;
  }
  function beep(freq, dur, volume) {
    const ctx = audioCtx();
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'sine';
    o.frequency.value = freq || 660;
    const t = ctx.currentTime;
    const peak = volume == null ? 0.05 : volume;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + (dur || 0.09));
    o.connect(g).connect(ctx.destination);
    o.start(t);
    o.stop(t + (dur || 0.09) + 0.03);
  }
  function download(name, text, mime) {
    const blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function wait(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  /* -------------------------------------------------------------------- voz */
  // Narração do protocolo (Web Speech API). Só precisa de um toque do usuário,
  // que já acontece no botão "Iniciar teste".
  const Voice = {
    supported:
      typeof window.speechSynthesis !== 'undefined' &&
      typeof window.SpeechSynthesisUtterance !== 'undefined',
    enabled: true,
    _voice: null,

    pick() {
      if (!this.supported) return null;
      let list = [];
      try {
        list = window.speechSynthesis.getVoices() || [];
      } catch (e) {
        list = [];
      }
      if (!list.length) return null;
      const pt = list.filter((v) => /^pt([-_]|$)/i.test(v.lang || ''));
      const br = pt.filter((v) => /br/i.test(v.lang || '') || /brasil|brazil/i.test(v.name || ''));
      return br[0] || pt[0] || list.find((v) => v.default) || list[0];
    },

    init() {
      if (!this.supported) return;
      const refresh = () => {
        const v = this.pick();
        if (v) this._voice = v;
      };
      refresh();
      try {
        window.speechSynthesis.addEventListener('voiceschanged', refresh);
      } catch (e) {
        window.speechSynthesis.onvoiceschanged = refresh;
      }
      // alguns navegadores só preenchem a lista depois de um tempo
      setTimeout(refresh, 600);
      setTimeout(refresh, 2000);
    },

    // fala e resolve quando termina (ou por estimativa, se 'end' não disparar)
    say(text, opt) {
      opt = opt || {};
      return new Promise((resolve) => {
        if (!this.supported || !this.enabled || !text) return resolve(false);
        const synth = window.speechSynthesis;
        let done = false;
        let watchdog = 0;
        const finish = (ok) => {
          if (done) return;
          done = true;
          if (watchdog) clearTimeout(watchdog);
          resolve(ok);
        };
        if (opt.interrupt !== false) {
          try {
            synth.cancel();
          } catch (e) {}
        }
        if (!this._voice) this._voice = this.pick();
        const u = new window.SpeechSynthesisUtterance(text);
        u.lang = 'pt-BR';
        if (this._voice) u.voice = this._voice;
        u.rate = opt.rate == null ? 1.03 : opt.rate;
        u.pitch = opt.pitch == null ? 1 : opt.pitch;
        u.volume = opt.volume == null ? 1 : opt.volume;
        u.onend = () => finish(true);
        u.onerror = () => finish(false);
        // estimativa generosa (~12 caracteres/segundo) caso 'end' não dispare
        const estimate = Math.max(1600, (String(text).length / 12) * 1000 + 1200);
        watchdog = setTimeout(() => finish(false), opt.timeout || estimate);
        try {
          synth.resume();
          synth.speak(u);
        } catch (e) {
          finish(false);
        }
      });
    },

    cancel() {
      if (!this.supported) return;
      try {
        window.speechSynthesis.cancel();
      } catch (e) {}
    },
  };

  /* ------------------------------------------------------------- navegação */
  function showView(name) {
    state.view = name;
    $$('.view').forEach((v) => v.classList.toggle('hidden', v.id !== 'view-' + name));
    $$('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
    window.scrollTo(0, 0);
  }

  /* --------------------------------------------------------------- ambiente */
  function renderEnv() {
    const d = window.SensorHub.diagnostics();
    const st = state.hub ? state.hub.status() : null;
    const pills = [];
    pills.push('<span class="pill ' + (d.secure ? 'ok' : 'bad') + '">' + (d.secure ? 'HTTPS' : 'HTTP') + '</span>');
    if (st && st.running) {
      pills.push(
        '<span class="pill ok">' +
          (st.mode === 'generic' ? 'IMU' : 'movimento') +
          (st.hz ? ' ' + st.hz + ' Hz' : '') +
          '</span>'
      );
    } else {
      pills.push('<span class="pill">sensor off</span>');
    }
    $('#envPills').innerHTML = pills.join('');
  }

  function setBanner(kind, title, detail) {
    const b = $('#sensorBanner');
    b.className = 'banner ' + (kind || '');
    const ico = b.querySelector('.ico');
    if (ico) ico.textContent = kind === 'ok' ? '●' : kind === 'danger' ? '⚠' : kind === 'warn' ? '⚠' : '◌';
    $('#sensorBannerText').innerHTML = '<b>' + title + '</b>' + (detail ? ' ' + detail : '');
  }

  function updateBanner(err) {
    const d = window.SensorHub.diagnostics();
    if (!d.secure) {
      setBanner(
        'danger',
        'Contexto inseguro (HTTP).',
        'Sensores exigem HTTPS. Abra por <b>https://</b> ou use a demonstração. Veja o README.'
      );
      return;
    }
    if (err) {
      setBanner('danger', 'Sensores indisponíveis.', String(err));
      return;
    }
    if (state.hub && state.hub.running) {
      const st = state.hub.status();
      setBanner(
        'ok',
        'Sensores ativos · ' + (st.mode === 'generic' ? 'IMU' : 'movimento') + ' · ' + (st.hz || 0) + ' Hz.',
        'Mantenha esta aba em primeiro plano durante o teste.'
      );
      return;
    }
    if (!d.generic && !d.deviceMotion) {
      setBanner('warn', 'Este navegador não expõe os sensores.', 'Você ainda pode rodar a demonstração simulada.');
      return;
    }
    setBanner('', 'Sensores desligados.', 'Toque em <b>Calibrar</b> ou <b>Iniciar teste</b> para ativar.');
  }

  /* ----------------------------------------------------------------- sensor */
  async function ensureSensors() {
    if (!state.hub) return false;
    if (state.hub.running) return true;
    try {
      state.pipeline.reset();
      await state.hub.start();
      renderEnv();
      updateBanner();
      return true;
    } catch (e) {
      renderEnv();
      updateBanner(e && e.message ? e.message : e);
      toast('Não foi possível ativar os sensores.', 4200);
      return false;
    }
  }

  function onStatus() {
    renderEnv();
    if (!state.running) updateBanner();
    if (!state.running && state.hub && !state.hub.running) resetPosture();
  }

  function onSample(s) {
    if (state.finished) return;
    if (!state.pipeline) return;
    const d = state.pipeline.push(s);
    state.lastSampleT = s.t;

    // durante a calibração guardamos o sinal bruto: o perfil é aprendido
    // a partir das fases guiadas, não dos limiares anteriores.
    if (state.calibRunning) {
      state.calibSamples.push({
        t: s.t,
        ax: s.ax,
        ay: s.ay,
        az: s.az,
        gx: s.gx,
        gy: s.gy,
        gz: s.gz,
      });
      if (state.calibSamples.length > 8000) {
        state.calibSamples.splice(0, state.calibSamples.length - 8000);
      }
    }

    if (state.running && state.detector && d.t >= state.detector.t0) {
      const evs = state.detector.push(d);
      d.phase = state.detector.state;
      state.buffer.push(d);
      if (state.curve.length === 0 || d.t - state.curve[state.curve.length - 1].t >= 100) {
        state.curve.push({ t: d.t, flex: d.flex, yaw: d.yaw, theta: d.theta, mag: d.mag, dyn: d.dyn });
      }
      if (evs.length) evs.forEach(handleEvent);
      updateRunUI(d);
      if (state.detector.state === 'DONE' && !state.finishing) {
        state.finishing = true;
        state.finishTimer = setTimeout(() => {
          if (state.running) finishTrial('auto');
        }, 2000);
      }
      if (state.detector.state === 'DONE') return; // avoid duplicate? still continue recording
    } else {
      d.phase = 'PRE';
      state.buffer.push(d);
      updatePreview(d);
    }

    if (state.buffer.length > 30000) state.buffer.splice(0, state.buffer.length - 30000);
  }

  function renderPosture(d) {
    const label = $('#postureLabel');
    if (!label) return;
    const flex = clamp(d.flex, 0, 1);
    const bar = $('#postureBar');
    if (bar) bar.style.width = Math.round(flex * 100) + '%';

    let text = 'Em transição';
    let kind = 'move';
    if (flex >= 0.72) {
      text = 'Sentado';
      kind = 'sit';
    } else if (flex <= 0.35) {
      text = 'Em pé';
      kind = 'stand';
    }
    label.textContent = text;
    label.className = 'posture-label ' + kind;

    const fx = $('#postureFlex');
    if (fx) fx.textContent = Math.round(flex * 100) + '%';
  }

  function resetPosture() {
    const label = $('#postureLabel');
    if (!label) return;
    label.textContent = '—';
    label.className = 'posture-label';
    const bar = $('#postureBar');
    if (bar) bar.style.width = '0%';
    const fx = $('#postureFlex');
    if (fx) fx.textContent = '—';
  }

  function updatePreview(d) {
    const now = performance.now();
    if (now - state.lastPreviewAt < 180) return;
    state.lastPreviewAt = now;
    renderPosture(d);
    if (state.hub && state.hub.running) {
      const st = state.hub.status();
      setBanner(
        'ok',
        'Sensores ativos · ' + (st.mode === 'generic' ? 'IMU' : 'movimento') + ' · ' + (st.hz || 0) + ' Hz.',
        'Sinal: postura do tronco ' + Math.round(d.flex * 100) + '% sentado · movimento ' + d.dyn.toFixed(1) + ' m/s².'
      );
    }
  }

  /* ------------------------------------------------------------- calibração */
  // Perfis version 2, indexados pelo ID do participante. Trocar de paciente
  // invalida o perfil ativo até que ele seja calibrado novamente.
  function participantId() {
    return $('#participant').value.trim();
  }

  function validProfile(c) {
    return !!(
      c &&
      c.version === 2 &&
      c.placement === 'chest' &&
      c.sitUp &&
      c.standUp &&
      isFinite(c.separationDeg)
    );
  }

  function loadCalibMap() {
    let disk = {};
    try {
      const raw = localStorage.getItem(LS_CALIB);
      const obj = raw ? JSON.parse(raw) : {};
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) disk = obj;
    } catch (e) {}
    return Object.assign({}, disk, state.calibMemory || {});
  }

  function currentProfile(id) {
    const p = id == null ? participantId() : id;
    if (!p) return null;
    const map = loadCalibMap();
    const c = map[p];
    return validProfile(c) && c.participant === p ? c : null;
  }

  function saveCalib(c) {
    if (!c || !c.participant) return;
    if (!state.calibMemory) state.calibMemory = {};
    state.calibMemory[c.participant] = c;
    try {
      const map = loadCalibMap();
      map[c.participant] = c;
      localStorage.setItem(LS_CALIB, JSON.stringify(map));
    } catch (e) {}
  }

  function profileLabel(c) {
    if (!c) return 'não calibrado';
    if (c.quality === 'good') return 'boa';
    if (c.quality === 'weak') return c.postureValid ? 'limitada' : 'por eventos';
    return 'inválida';
  }

  function renderCalib() {
    const id = participantId();
    const c = currentProfile(id);
    if (c) state.pipeline.setCalib(c);
    else state.pipeline.setCalib(C.defaultTrunkCalib());

    $('#calibSep').textContent = c ? Math.round(c.separationDeg) + '°' : '—';
    $('#calibQuality').textContent = profileLabel(c);
    $('#calibCellSep').className = 'calib-cell' + (c ? (c.separationDeg >= 4 ? ' good' : ' bad') : '');
    $('#calibCellQuality').className = 'calib-cell' + (c ? (c.quality === 'good' ? ' good' : ' bad') : '');

    const note = $('#calibNote');
    if (!id) {
      note.textContent = 'Informe o ID do participante e faça a calibração.';
    } else if (!c) {
      note.textContent = 'Sem calibração válida para "' + id + '". O teste fica bloqueado até calibrar.';
    } else if (!c.postureValid) {
      note.textContent =
        'Calibrado em ' +
        fmtDate(c.at) +
        ' · separação pequena (' +
        Math.round(c.separationDeg) +
        '°): o app usará a sequência de eventos deste paciente.';
    } else {
      note.textContent =
        'Calibrado em ' +
        fmtDate(c.at) +
        ' · qualidade ' +
        profileLabel(c) +
        (c.quality === 'weak' ? ' · se possível, repita com o tronco mais firme.' : '.');
    }
    updateStartGate();
  }

  function updateStartGate() {
    const id = participantId();
    const ok = !!currentProfile(id);
    const gate = $('#startGate');
    if (!id) gate.textContent = 'Informe o ID do participante e calibre para liberar o teste.';
    else if (!ok) gate.textContent = 'Calibre "' + id + '" para liberar o teste.';
    else gate.textContent = 'Perfil de "' + id + '" pronto. Troque de paciente ⇒ nova calibração.';
    $('#btnStart').disabled = !ok;
  }

  function setCalibSteps(active) {
    $('#calSteps').innerHTML = CAL_STEPS.map((s, i) => {
      const cls = i < active ? 'done' : i === active ? 'active' : '';
      return '<i class="' + cls + '">' + (i + 1) + ' ' + s.label + '</i>';
    }).join('');
  }

  function calTick(ms, seq, totalElapsed) {
    return new Promise((resolve) => {
      const t0 = performance.now();
      const iv = setInterval(() => {
        if (!state.calibRunning || state.seqId !== seq) {
          clearInterval(iv);
          return resolve(false);
        }
        const el = performance.now() - t0;
        const p = clamp(el / ms, 0, 1);
        $('#calRunBar').style.width = Math.round(clamp((totalElapsed + el) / (CAL_STEPS.length * CAL_STEP_MS), 0, 1) * 100) + '%';
        $('#calCount').textContent = String(Math.max(1, Math.ceil((ms - el) / 1000)));
        if (p >= 1) {
          clearInterval(iv);
          resolve(true);
        }
      }, 80);
    });
  }

  async function openCalibration() {
    if (state.running || state.preparing || state.calibRunning) return;
    if (!participantId()) {
      toast('Informe o ID do participante antes de calibrar.', 4200);
      $('#participant').focus();
      return;
    }
    showView('calib');
    $('#calWho').textContent = 'Paciente: ' + participantId() + ' · celular no peito/esterno.';
    $('#calCue').textContent = 'Pronto para calibrar.';
    $('#calSub').textContent = 'Toque em começar e siga as instruções.';
    $('#calCount').textContent = '—';
    $('#calResult').textContent = '';
    $('#calRunBar').style.width = '0%';
    $('#btnCalGo').disabled = false;
    $('#btnCalGo').textContent = 'Começar calibração';
    setCalibSteps(-1);
  }

  function cancelCalibration(silent) {
    if (!state.calibRunning && state.view !== 'calib') return;
    state.calibRunning = false;
    state.seqId += 1;
    Voice.cancel();
    releaseWakeLock();
    state.calibSamples = [];
    state.calibPhases = [];
    showView('home');
    renderCalib();
    updateBanner();
    if (!silent) toast('Calibração cancelada.');
  }

  function clearCalibration() {
    const id = participantId();
    if (!id) return;
    if (!confirm('Apagar a calibração de "' + id + '"?')) return;
    try {
      const map = loadCalibMap();
      delete map[id];
      localStorage.setItem(LS_CALIB, JSON.stringify(map));
    } catch (e) {}
    state.pipeline.setCalib(C.defaultTrunkCalib());
    renderCalib();
    $('#calResult').textContent = 'Calibração apagada. Faça uma nova antes do teste.';
    toast('Calibração apagada.');
  }

  async function runCalibration() {
    if (state.calibRunning || state.running || state.preparing) return;
    const id = participantId();
    if (!id) {
      toast('Informe o ID do participante antes de calibrar.', 4200);
      return;
    }
    audioCtx();
    if (!(await ensureSensors())) return;

    state.calibRunning = true;
    state.calibSamples = [];
    state.calibPhases = [];
    state.seqId += 1;
    const seq = state.seqId;
    $('#btnCalGo').disabled = true;
    $('#btnCalGo').textContent = 'Calibrando…';
    $('#calResult').textContent = '';
    await requestWakeLock();

    try {
      $('#calCue').textContent = 'Prepare-se em pé, em frente à cadeira.';
      $('#calSub').textContent = 'A coleta começa em 3 segundos.';
      setCalibSteps(-1);
      Voice.say('Vamos calibrar. Fique em pé, em frente à cadeira, com o celular preso ao peito.');
      for (let i = 3; i > 0 && state.calibRunning && state.seqId === seq; i--) {
        $('#calCount').textContent = String(i);
        beep(520, 0.07, 0.06);
        await wait(1000);
      }
      if (!state.calibRunning || state.seqId !== seq) return;

      let elapsed = 0;
      for (let i = 0; i < CAL_STEPS.length; i++) {
        const step = CAL_STEPS[i];
        const t0 = performance.now();
        state.calibPhases.push({ key: step.cue, pose: step.pose, t0 });
        setCalibSteps(i);
        $('#calCue').textContent = step.cue;
        $('#calSub').textContent = 'Etapa ' + (i + 1) + ' de ' + CAL_STEPS.length + ' · 5 segundos.';
        beep(step.pose === 'sit' ? 760 : 990, 0.16, 0.13);
        vibrate(70);
        Voice.say(step.say);
        const ok = await calTick(CAL_STEP_MS, seq, elapsed);
        state.calibPhases[state.calibPhases.length - 1].t1 = performance.now();
        elapsed += CAL_STEP_MS;
        if (!ok) return;
      }

      beep(1180, 0.22, 0.14);
      $('#calCount').textContent = '✓';
      $('#calCue').textContent = 'Analisando o padrão deste paciente…';
      $('#calSub').textContent = 'Aprendendo posturas e rajadas de movimento.';
      state.calibRunning = false;

      const profile = C.analyzeTrunkCalibration(state.calibSamples, state.calibPhases, { participant: id });
      setCalibSteps(CAL_STEPS.length);

      if (!validProfile(profile)) {
        state.pipeline.setCalib(C.defaultTrunkCalib());
        $('#calResult').className = 'hint cal-result-weak';
        $('#calResult').textContent =
          'Calibração insuficiente (' + (profile.details.reason || 'dados incompletos') + '). Repita com 3 ciclos completos.';
        toast('Não foi possível validar a calibração. Repita.', 4800);
        return;
      }

      saveCalib(profile);
      state.pipeline.setCalib(profile);
      $('#calResult').className = 'hint ' + (profile.quality === 'good' ? 'cal-result-good' : 'cal-result-weak');
      $('#calResult').textContent =
        'Perfil salvo: separação ' +
        profile.separationDeg.toFixed(1).replace('.', ',') +
        '° · qualidade ' +
        profileLabel(profile) +
        ' · ' +
        profile.cycles +
        ' ciclos. ' +
        (profile.postureValid ? 'Detecção por postura.' : 'Detecção pela sequência de eventos.');
      $('#calCue').textContent = 'Calibração concluída.';
      $('#calSub').textContent = 'Você já pode voltar e iniciar o teste.';
      toast('Calibração de "' + id + '" concluída.');
    } finally {
      const wasRunning = state.calibRunning;
      state.calibRunning = false;
      releaseWakeLock();
      $('#btnCalGo').disabled = false;
      $('#btnCalGo').textContent = 'Refazer calibração';
      if (state.view === 'calib' && !wasRunning) renderCalib();
    }
  }

  /* ------------------------------------------------------------------ teste */
  function nowMs() {
    if (state.demo) return state.lastSampleT != null ? state.lastSampleT : state.trial ? state.trial.t0 : 0;
    return performance.now();
  }

  function currentPlacement() {
    return 'chest';
  }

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

  function countdown(n) {
    return new Promise((resolve) => {
      const el = $('#countdown');
      el.classList.remove('hidden');
      let i = n;
      const step = () => {
        if (i === 0) {
          el.textContent = 'JÁ';
          beep(940, 0.22);
          vibrate(70);
          resolve();
          setTimeout(() => el.classList.add('hidden'), 550);
          return;
        }
        el.textContent = String(i);
        el.style.animation = 'none';
        void el.offsetWidth;
        el.style.animation = '';
        beep(620, 0.08);
        vibrate(25);
        i--;
        setTimeout(step, 1000);
      };
      step();
    });
  }

  // contagem visual 5..1 com clique discreto (não confundir com os bipes de comando)
  function visualCountdown(n, seqId) {
    return new Promise((resolve) => {
      const el = $('#countdown');
      el.classList.remove('hidden');
      let i = n;
      const step = () => {
        if (seqId != null && state.seqId !== seqId) {
          el.classList.add('hidden');
          return resolve(false);
        }
        if (i <= 0) {
          el.classList.add('hidden');
          return resolve(true);
        }
        el.textContent = String(i);
        el.style.animation = 'none';
        void el.offsetWidth;
        el.style.animation = '';
        beep(240, 0.05, 0.02);
        i--;
        setTimeout(step, 1000);
      };
      step();
    });
  }

  // Roteiro falado do protocolo, com o 2º bipe como largada (t0 do cronômetro).
  async function preTrialSequence(seqId) {
    const alive = () => state.preparing && state.seqId === seqId;
    const cue = (text) => {
      $('#runCue').textContent = text;
    };

    setChip('sit', 'Preparando');

    // 1) instrução inicial
    cue('Fique em pé, em frente à cadeira.');
    await Voice.say('O teste vai começar em cinco segundos. Fique em pé, em frente à cadeira.');
    if (!alive()) return false;

    // 2) contagem até o 1º bipe
    cue('Em 5 segundos: sente-se na cadeira.');
    const c1 = await visualCountdown(5, seqId);
    if (!alive() || c1 === false) return false;

    // 3) 1º BIPE — sentar
    beep(880, 0.26, 0.15);
    setTimeout(() => beep(880, 0.26, 0.15), 320);
    vibrate(150);
    cue('Sente-se na cadeira e aguarde.');
    await Voice.say('Sente-se na cadeira e aguarde mais cinco segundos.');
    if (!alive()) return false;

    // 4) contagem até o 2º bipe
    cue('Em 5 segundos: pode se levantar.');
    const c2 = await visualCountdown(5, seqId);
    if (!alive() || c2 === false) return false;

    // 5) 2º BIPE — largada (o cronômetro começa aqui)
    beep(1175, 0.3, 0.17);
    setTimeout(() => beep(1568, 0.34, 0.14), 330);
    vibrate(200);
    cue('Pode ir: levante, ande até a marca, vire e volte.');
    // a fala sai logo depois do bipe, sem segurar o t0
    setTimeout(() => {
      Voice.say(
        'Pode se levantar. Caminhe até a marcação, dê meia volta e sente-se novamente.'
      );
    }, 1400);
    return true;
  }

  async function startTrial(demo) {
    if (state.running || state.preparing || state.calibRunning) return;
    if (!demo) {
      // o teste só começa com um perfil válido aprendido para ESTE paciente
      const profile = currentProfile();
      if (!profile) {
        toast('Calibre este paciente antes de iniciar o teste.', 4200);
        await openCalibration();
        return;
      }
      state.pipeline.setCalib(profile);
      if (!(await ensureSensors())) return;
    } else if (state.hub) {
      state.hub.stop();
      renderEnv();
      updateBanner();
    }

    state.demo = !!demo;
    if (demo) {
      // a demonstração usa o perfil sintético e devolve o perfil real depois
      state.calibBackup = Object.assign({}, state.pipeline.calib);
      state.pipeline.setCalib(C.defaultTrunkCalib());
      state.pipeline.reset();
    }
    state.events = [];
    state.curve = [];
    state.summary = null;
    state.finished = false;
    state.finishing = false;
    state.finishTimer = null;
    state.detector = null;

    showView('run');
    document.body.classList.add('locked');
    $('#runTimer').innerHTML = fmtTimer(0);
    $('#runCue').textContent = 'Prepare-se…';
    $('#mSteps').textContent = '0';
    $('#mTurn').textContent = '0°';
    $('#mPosture').textContent = '—';
    $('#mDyn').textContent = '—';
    setChip('sit', 'Sentado');

    if (!demo) await requestWakeLock();
    audioCtx();

    if (demo) {
      // a demonstração simula o teste; mantém a contagem curta e sem narração
      await countdown(3);
    } else {
      state.seqId += 1;
      const seqId = state.seqId;
      state.preparing = true;
      const ok = await preTrialSequence(seqId);
      state.preparing = false;
      if (!ok || state.seqId !== seqId) {
        $('#countdown').classList.add('hidden');
        return;
      }
    }

    state.pipeline.beginTrial();
    const t0 = demo ? 1500 : performance.now();
    state.detector = new C.TugDetector(state.pipeline.calib);
    state.detector.start(t0);
    state.trial = {
      t0,
      startedAt: new Date().toISOString(),
      participant: $('#participant').value.trim(),
      distanceM: parseFloat($('#distance').value) || 3,
      placement: currentPlacement(),
      calib: Object.assign({}, state.pipeline.calib),
      demo: !!demo,
    };
    state.running = true;
    startTimerLoop();
    if (demo) startDemo();
  }

  function startDemo() {
    const sim = C.simulateTUG({});
    const samples = sim.samples;
    const mapStart = performance.now() - sim.truth.tGo;
    let i = 0;
    toast('Demonstração com dados simulados (celular no tronco).', 4000);

    const tick = () => {
      if (!state.running) return;
      const simNow = performance.now() - mapStart;
      let guard = 0;
      while (i < samples.length && samples[i].t <= simNow && guard < 800) {
        onSample(samples[i++]);
        if (!state.running) return;
        guard++;
      }
      if (i >= samples.length) {
        if (state.running) finishTrial('demo-end');
        return;
      }
      // a demo não depende de requestAnimationFrame (funciona em aba em segundo plano)
      const el = (nowMs() - state.trial.t0) / 1000;
      $('#runTimer').innerHTML = fmtTimer(el);
      drawChart($('#liveChart'), state.curve, state.events, { t0: state.trial.t0, tEnd: nowMs() });
      state.demoTimer = setTimeout(tick, 40);
    };
    state.demoTimer = setTimeout(tick, 40);
  }

  function setChip(kind, label) {
    const el = $('#runPhase');
    el.className = 'phase-chip ' + (kind || 'sit');
    el.textContent = label;
  }

  function handleEvent(ev) {
    state.events.push(ev);
    switch (ev.type) {
      case 'motionStart':
        $('#runCue').textContent = 'Levante-se.';
        setChip('stand', 'Levantando');
        beep(700, 0.07);
        break;
      case 'standUp':
        $('#runCue').textContent = 'Ande até a marca.';
        setChip('walk', 'Ida');
        beep(760, 0.08);
        break;
      case 'walkStart':
        setChip('walk', 'Ida');
        break;
      case 'turnStart':
        $('#runCue').textContent = 'Vire.';
        setChip('turn', 'Giro');
        beep(820, 0.09);
        break;
      case 'turnEnd':
        $('#runCue').textContent = 'Volte e sente-se.';
        setChip('walk', 'Volta');
        beep(760, 0.08);
        break;
      case 'sitDown':
        $('#runCue').textContent = 'Concluído.';
        setChip('done', 'Concluído');
        beep(980, 0.16);
        vibrate(90);
        break;
      case 'timeout':
        toast('Tempo máximo do teste atingido.');
        break;
      default:
        break;
    }
  }

  function updateRunUI(d) {
    const st = state.detector.state;
    const ui = PHASE_UI[st] || PHASE_UI.SITTING;
    setChip(ui[0], ui[1]);
    $('#mSteps').textContent = String(d.steps);
    const turn = state.detector.turnAngle != null ? state.detector.turnAngle : state.detector.standT != null ? d.yaw : 0;
    $('#mTurn').textContent = Math.round(turn) + '°';
    $('#mPosture').textContent = Math.round(d.flex * 100) + '%';
    $('#mDyn').textContent = d.dyn.toFixed(1);
    const hz = state.hub && state.hub.hz ? Math.round(state.hub.hz) : state.pipeline.hz ? Math.round(state.pipeline.hz) : 0;
    $('#runHz').textContent = hz ? hz + ' Hz' : '— Hz';
  }

  function startTimerLoop() {
    cancelAnimationFrame(state.raf);
    const loop = () => {
      if (!state.running) return;
      const elapsedS =
        state.detector && state.detector.state === 'DONE' && state.detector.tEnd != null
          ? (state.detector.tEnd - state.trial.t0) / 1000
          : (nowMs() - state.trial.t0) / 1000;
      $('#runTimer').innerHTML = fmtTimer(elapsedS);
      drawChart($('#liveChart'), state.curve, state.events, {
        t0: state.trial.t0,
        tEnd: nowMs(),
      });
      state.raf = requestAnimationFrame(loop);
    };
    state.raf = requestAnimationFrame(loop);
  }

  function restoreDemoCalib() {
    if (!state.calibBackup) return;
    state.pipeline.setCalib(state.calibBackup);
    state.calibBackup = null;
  }

  function finishTrial(reason) {
    if (!state.running) {
      if (state.preparing) cancelTrial();
      return;
    }
    state.running = false;
    Voice.cancel();
    clearTimeout(state.finishTimer);
    state.finishTimer = null;
    state.finished = true;
    cancelAnimationFrame(state.raf);
    clearTimeout(state.demoTimer);
    releaseWakeLock();
    restoreDemoCalib();
    document.body.classList.remove('locked');

    if (!state.detector) return;
    if (state.detector.state !== 'DONE') state.detector.stop(nowMs());
    const sum = C.summarize(state.detector, { distanceM: state.trial.distanceM });
    sum.startedAt = state.trial.startedAt;
    sum.participant = state.trial.participant;
    sum.placement = state.trial.placement;
    sum.calib = state.trial.calib;
    sum.demo = state.trial.demo;
    sum.durationSamples = state.buffer.filter((b) => b.t >= state.trial.t0 && b.t <= sum.tEnd).length;
    state.summary = sum;
    state.saved = false;
    showView('result');
    renderResult(sum);
    beep(880, 0.12);
  }

  function cancelTrial() {
    if (!state.running && !state.preparing && state.view !== 'run') return;
    state.seqId += 1;
    state.preparing = false;
    state.running = false;
    Voice.cancel();
    clearTimeout(state.finishTimer);
    state.finishTimer = null;
    state.finished = true;
    cancelAnimationFrame(state.raf);
    clearTimeout(state.demoTimer);
    releaseWakeLock();
    restoreDemoCalib();
    document.body.classList.remove('locked');
    state.detector = null;
    state.trial = null;
    $('#countdown').classList.add('hidden');
    showView('home');
    updateBanner();
    toast('Teste cancelado.');
  }

  /* ------------------------------------------------------------------ chart */
  function drawChart(canvas, curve, events, opt) {
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    // altura alvo é fixada uma única vez (o atributo height muda ao ajustar o backing store)
    if (!canvas._cssH) {
      const attr = parseInt(canvas.getAttribute('height'), 10) || 170;
      canvas._cssH = clamp(attr, 100, 320);
    }
    const cssH = canvas._cssH;
    canvas.style.height = cssH + 'px';
    const cssW = Math.max(220, canvas.clientWidth || 320);
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const pad = { l: 34, r: 10, t: 12, b: 18 };
    const w = cssW - pad.l - pad.r;
    const h = cssH - pad.t - pad.b;
    const lane1 = h * 0.34;
    const gap = 10;
    const lane2H = h * 0.26;
    const lane2Y = pad.t + lane1 + gap;
    const lane3H = h - lane1 - lane2H - 2 * gap;
    const lane3Y = lane2Y + lane2H + gap;
    const t0 = opt.t0;
    let span = Math.max(15000, (opt.tEnd || 0) - t0 + 800);
    const tEnd = t0 + span;
    const x = (t) => pad.l + clamp((t - t0) / span, 0, 1) * w;

    // grade de tempo
    ctx.strokeStyle = 'rgba(255,255,255,0.055)';
    ctx.fillStyle = '#647984';
    ctx.font = '10px system-ui, sans-serif';
    ctx.lineWidth = 1;
    const stepS = span > 30000 ? 10 : span > 18000 ? 5 : 2;
    for (let s = 0; s <= span / 1000; s += stepS) {
      const px = x(t0 + s * 1000);
      ctx.beginPath();
      ctx.moveTo(px, pad.t);
      ctx.lineTo(px, pad.t + h);
      ctx.stroke();
      ctx.textAlign = 'center';
      ctx.fillText(s + 's', px, cssH - 5);
    }

    // rótulos das faixas
    ctx.textAlign = 'left';
    ctx.font = '10px system-ui, sans-serif';
    const labelY = (y) => y + 9;
    ctx.fillStyle = '#3dd6a9';
    ctx.fillText('postura', 2, labelY(pad.t));
    ctx.fillStyle = '#f7b955';
    ctx.fillText('giro', 2, labelY(lane2Y));
    ctx.fillStyle = '#5db2ff';
    ctx.fillText('movim.', 2, labelY(lane3Y));

    if (!curve || curve.length < 2) {
      ctx.textAlign = 'center';
      ctx.fillStyle = '#647984';
      ctx.font = '12px system-ui, sans-serif';
      ctx.fillText('aguardando sinal…', cssW / 2, pad.t + h / 2);
      return;
    }

    // faixa 1: postura do tronco, 0..1
    const y1 = (f) => pad.t + lane1 * (1 - clamp(f, 0, 1));
    ctx.beginPath();
    ctx.moveTo(x(curve[0].t), y1(curve[0].flex));
    for (let i = 1; i < curve.length; i++) ctx.lineTo(x(curve[i].t), y1(curve[i].flex));
    ctx.strokeStyle = '#3dd6a9';
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.lineTo(x(curve[curve.length - 1].t), pad.t + lane1);
    ctx.lineTo(x(curve[0].t), pad.t + lane1);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, pad.t, 0, pad.t + lane1);
    grad.addColorStop(0, 'rgba(61,214,169,0.26)');
    grad.addColorStop(1, 'rgba(61,214,169,0.015)');
    ctx.fillStyle = grad;
    ctx.fill();

    // faixa 2: yaw
    let maxYaw = 90;
    for (const p of curve) maxYaw = Math.max(maxYaw, Math.abs(p.yaw));
    maxYaw = Math.ceil(maxYaw / 45) * 45;
    const y2 = (v) => lane2Y + lane2H * (0.5 - clamp(v / (2 * maxYaw), -0.5, 0.5));
    ctx.beginPath();
    ctx.moveTo(x(t0), y2(0));
    ctx.lineTo(x(tEnd), y2(0));
    ctx.setLineDash([3, 4]);
    ctx.strokeStyle = 'rgba(255,255,255,0.14)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(x(curve[0].t), y2(curve[0].yaw));
    for (let i = 1; i < curve.length; i++) ctx.lineTo(x(curve[i].t), y2(curve[i].yaw));
    ctx.strokeStyle = '#f7b955';
    ctx.lineWidth = 1.8;
    ctx.stroke();

    // faixa 3: magnitude do movimento (oscilação bruta, m/s²)
    let maxDyn = 1;
    for (const p of curve) maxDyn = Math.max(maxDyn, Math.abs(p.dyn || 0));
    maxDyn = Math.max(2, Math.ceil(maxDyn * 1.2));
    const y3 = (v) => lane3Y + lane3H * (1 - clamp(Math.abs(v) / maxDyn, 0, 1));
    ctx.beginPath();
    ctx.moveTo(x(curve[0].t), y3(curve[0].dyn || 0));
    for (let i = 1; i < curve.length; i++) ctx.lineTo(x(curve[i].t), y3(curve[i].dyn || 0));
    ctx.strokeStyle = '#5db2ff';
    ctx.lineWidth = 1.4;
    ctx.stroke();
    // linha de base zero
    ctx.beginPath();
    ctx.moveTo(x(t0), y3(0));
    ctx.lineTo(x(tEnd), y3(0));
    ctx.setLineDash([2, 3]);
    ctx.strokeStyle = 'rgba(93,178,255,0.25)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.setLineDash([]);

    // eventos (linha vertical + nome)
    if (events && events.length) {
      for (const ev of events) {
        const px = x(ev.t);
        ctx.beginPath();
        ctx.moveTo(px, pad.t);
        ctx.lineTo(px, pad.t + h);
        ctx.setLineDash([2, 3]);
        ctx.strokeStyle = 'rgba(255,255,255,0.22)';
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.save();
        ctx.translate(px + 3, pad.t + 4);
        ctx.rotate(Math.PI / 2);
        ctx.font = '9px system-ui, sans-serif';
        ctx.fillStyle = 'rgba(255,255,255,0.55)';
        ctx.textAlign = 'left';
        const name = (ev.type || '').replace('Start', '↓').replace('End', '↑');
        ctx.fillText(name, 0, 0);
        ctx.restore();
      }
    }
  }

  /* ---------------------------------------------------------------- resultado */
  function renderResult(sum) {
    $('#resTotal').innerHTML = fmt(sum.totalS, 2) + '<span>s</span>';
    const cls = sum.classification;
    const badge = $('#resBadge');
    badge.className = 'badge ' + cls.tone;
    badge.textContent = cls.label + (cls.note ? ' · ' + cls.note : '');
    const who = sum.participant ? sum.participant + ' · ' : '';
    $('#resSub').textContent =
      who +
      fmtDate(sum.startedAt) +
      ' · ' +
      (PLACE_LABEL[sum.placement] || '—') +
      (sum.demo ? ' · demonstração' : '');

    // barra empilhada
    const phases = sum.phases.filter((p) => p.s != null && p.s > 0);
    const totalPhase = phases.reduce((a, p) => a + p.s, 0) || 1;
    $('#resStack').innerHTML = phases
      .map(
        (p) =>
          '<i style="width:' +
          ((p.s / totalPhase) * 100).toFixed(2) +
          '%;background:' +
          (PHASE_COLORS[p.key] || '#666') +
          '"></i>'
      )
      .join('');

    // lista de fases
    const maxPhase = Math.max.apply(
      null,
      sum.phases.map((p) => (p.s == null ? 0 : p.s)).concat([0.1])
    );
    $('#resPhases').innerHTML = sum.phases
      .map((p) => {
        const has = p.s != null;
        return (
          '<div class="phase-row">' +
          '<span class="lbl">' +
          p.label +
          '</span>' +
          '<span class="track"><i style="width:' +
          (has ? ((p.s / maxPhase) * 100).toFixed(1) : 0) +
          '%;background:' +
          (PHASE_COLORS[p.key] || '#666') +
          '"></i></span>' +
          '<span class="val">' +
          (has ? fmt(p.s, 2) + ' s' : '—') +
          '</span>' +
          '</div>'
        );
      })
      .join('');

    // métricas
    const stats = [
      ['Passos', sum.steps, ''],
      ['Cadência', sum.cadence != null ? Math.round(sum.cadence) : null, 'passos/min'],
      ['Giro', sum.turnAngleDeg != null ? Math.round(Math.abs(sum.turnAngleDeg)) : null, '°'],
      ['Velocidade est.', sum.gaitSpeed != null ? fmt(sum.gaitSpeed, 2) : null, 'm/s'],
      ['Distância (ida)', sum.distanceM, 'm'],
      ['Amostras', sum.durationSamples || null, ''],
    ];
    $('#resStats').innerHTML = stats
      .map(
        (s) =>
          '<div class="stat"><small>' +
          s[0] +
          '</small><b>' +
          (s[1] == null ? '—' : s[1]) +
          (s[2] ? ' <i>' + s[2] + '</i>' : '') +
          '</b></div>'
      )
      .join('');

    $('#resWarn').innerHTML = (sum.warnings || []).map((wr) => '<li>' + wr + '</li>').join('');

    drawChart($('#resChart'), state.curve, state.events, { t0: sum.t0, tEnd: sum.tEnd });
  }

  /* ---------------------------------------------------------------- histórico */
  function loadTrials() {
    try {
      const raw = localStorage.getItem(LS_TRIALS);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) {
      return [];
    }
  }

  function saveTrial() {
    if (!state.summary) return;
    if (state.saved) {
      toast('Este teste já foi salvo.');
      return;
    }
    const list = loadTrials();
    list.unshift({
      id: 't' + Date.now(),
      startedAt: state.summary.startedAt,
      participant: state.summary.participant || '',
      placement: state.summary.placement,
      demo: !!state.summary.demo,
      totalS: state.summary.totalS,
      summary: state.summary,
      curve: state.curve.filter((_, i) => i % 2 === 0),
    });
    try {
      localStorage.setItem(LS_TRIALS, JSON.stringify(list.slice(0, 200)));
      state.saved = true;
      toast('Teste salvo no histórico.');
      renderHistory();
    } catch (e) {
      toast('Não foi possível salvar (armazenamento cheio).');
    }
  }

  function renderHistory() {
    const list = loadTrials();
    const box = $('#histList');
    if (!list.length) {
      box.innerHTML = '<div class="empty">Nenhum teste salvo ainda.</div>';
      return;
    }
    box.innerHTML = list
      .map((t) => {
        const s = t.summary || {};
        const cls = s.classification || {};
        return (
          '<div class="hist-item" data-id="' + t.id + '" style="cursor:pointer">' +
          '<div><div class="who">' + (t.participant || 'Sem ID') + (t.demo ? ' · demo' : '') + '</div>' +
          '<div class="when">' + fmtDate(t.startedAt) + ' · ' + (PLACE_LABEL[t.placement] || '—') + '</div></div>' +
          '<div><div class="tot">' + fmt(t.totalS, 2) + '<small> s</small></div>' +
          '<div class="cls" style="color:' + (cls.tone === 'good' ? '#3dd6a9' : cls.tone === 'warn' ? '#f7b955' : cls.tone === 'bad' ? '#ff6f6f' : '#8ea3ae') + '">' +
          (cls.label || '—') + '</div></div>' +
          '</div>'
        );
      })
      .join('');
  }

  function exportHistoryCsv() {
    const list = loadTrials();
    if (!list.length) {
      toast('Histórico vazio.');
      return;
    }
    const head = [
      'iniciado_em',
      'participante',
      'posicao',
      'demo',
      'total_s',
      'reacao_s',
      'levantar_s',
      'ida_s',
      'giro_s',
      'volta_s',
      'sentar_s',
      'passos',
      'cadencia_passos_min',
      'angulo_giro_deg',
      'velocidade_m_s',
      'distancia_m',
      'classificacao',
    ];
    const lines = [head.join(';')];
    for (const t of list) {
      const s = t.summary || {};
      lines.push(
        [
          s.startedAt || '',
          t.participant || '',
          PLACE_LABEL[t.placement] || '',
          t.demo ? 'sim' : 'nao',
          csvNum(s.totalS, 2),
          csvNum(s.reactionS, 2),
          csvNum(s.sitToStandS, 2),
          csvNum(s.walkOutS, 2),
          csvNum(s.turnS, 2),
          csvNum(s.walkBackS, 2),
          csvNum(s.sitDownS, 2),
          s.steps == null ? '' : s.steps,
          csvNum(s.cadence, 0),
          csvNum(s.turnAngleDeg, 1),
          csvNum(s.gaitSpeed, 2),
          csvNum(s.distanceM, 1),
          (s.classification && s.classification.label) || '',
        ].join(';')
      );
    }
    download('tug_historico_' + stamp() + '.csv', '\ufeffsep=;\n' + lines.join('\n'), 'text/csv;charset=utf-8');
  }

  /* -------------------------------------------------------------------- CSV */
  function exportTrialCsv() {
    const sum = state.summary;
    if (!sum || !state.buffer.length) {
      toast('As amostras brutas ficam disponíveis apenas logo após o teste.');
      return;
    }
    const t0 = sum.t0;
    const tEnd = sum.tEnd != null ? sum.tEnd : t0;
    const rows = state.buffer.filter((b) => b.t >= t0 - 2000 && b.t <= tEnd + 500);
    const head = [
      't_rel_s',
      'ax_ms2',
      'ay_ms2',
      'az_ms2',
      'gx_dps',
      'gy_dps',
      'gz_dps',
      'postura_tronco',
      'postura_valida',
      'movimento_ms2',
      'yaw_deg',
      'yaw_rate_dps',
      'passos',
      'fase',
    ];
    const lines = [head.join(';')];
    for (const b of rows) {
      lines.push(
        [
          csvNum((b.t - t0) / 1000, 3),
          csvNum(b.ax, 3),
          csvNum(b.ay, 3),
          csvNum(b.az, 3),
          csvNum(b.wx * (180 / Math.PI), 2),
          csvNum(b.wy * (180 / Math.PI), 2),
          csvNum(b.wz * (180 / Math.PI), 2),
          csvNum(b.flex, 3),
          b.postureValid === false ? 0 : 1,
          csvNum(b.dyn, 3),
          csvNum(b.yaw, 2),
          csvNum(b.yawRate, 2),
          b.steps,
          b.phase || '',
        ].join(';')
      );
    }
    const name =
      'tug_' + stamp() + '_' + (sum.participant ? sum.participant.replace(/[^\w-]+/g, '') : 'anon') + '.csv';
    download(name, '\ufeffsep=;\n' + lines.join('\n'), 'text/csv;charset=utf-8');
  }

  function exportTrialJson() {
    const sum = state.summary;
    if (!sum) return;
    const payload = {
      app: 'TUG-IMU',
      version: '0.1.0-poc',
      generatedAt: new Date().toISOString(),
      trial: state.trial,
      summary: sum,
      events: state.events,
      calibration: state.pipeline ? state.pipeline.calib : null,
      sensor: state.hub ? state.hub.status() : null,
      samples: state.buffer.filter((b) => b.t >= sum.t0 - 2000 && b.t <= (sum.tEnd || 0) + 500).length,
    };
    download(
      'tug_' + stamp() + '_resumo.json',
      JSON.stringify(payload, null, 2),
      'application/json;charset=utf-8'
    );
  }

  /* ------------------------------------------------------------------- init */
  function init() {
    state.hub = new window.SensorHub();
    state.pipeline = new C.TugPipeline();
    Voice.init();

    // preferência de voz
    const voiceOn = $('#voiceOn');
    try {
      if (localStorage.getItem(LS_VOICE) === '0') voiceOn.checked = false;
    } catch (e) {}
    Voice.enabled = voiceOn.checked;
    voiceOn.addEventListener('change', () => {
      Voice.enabled = voiceOn.checked;
      try {
        localStorage.setItem(LS_VOICE, voiceOn.checked ? '1' : '0');
      } catch (e) {}
      if (!voiceOn.checked) Voice.cancel();
    });
    $('#btnVoiceTest').addEventListener('click', () => {
      audioCtx();
      if (!voiceOn.checked) {
        voiceOn.checked = true;
        Voice.enabled = true;
        try {
          localStorage.setItem(LS_VOICE, '1');
        } catch (e) {}
      }
      if (!Voice.supported) {
        toast('Este navegador não tem voz sintetizada. O teste continua só com os bipes.', 5000);
        return;
      }
      Voice.say(
        'O teste vai começar em cinco segundos. Fique em pé, em frente à cadeira. ' +
          'No primeiro bipe, sente-se e aguarde. No segundo bipe, levante-se, caminhe até a marcação, ' +
          'dê meia volta e sente-se novamente.'
      );
    });

    // aplica o perfil do paciente atual (ou bloqueia, se não houver)
    renderCalib();
    $('#participant').addEventListener('input', () => {
      if (state.calibRunning) return;
      renderCalib();
      resetPosture();
    });

    state.hub.onSample = onSample;
    state.hub.onStatus = onStatus;
    renderEnv();
    updateBanner();

    // navegação
    $$('.tabbar button').forEach((b) => {
      b.addEventListener('click', () => {
        if (state.running || state.preparing || state.calibRunning) return;
        showView(b.dataset.view);
      });
    });

    // calibração personalizada por paciente
    $('#btnCalib').addEventListener('click', () => {
      audioCtx();
      openCalibration();
    });
    $('#btnCalGo').addEventListener('click', () => {
      audioCtx();
      runCalibration();
    });
    $('#btnCalBack').addEventListener('click', () => cancelCalibration(!state.calibRunning));
    $('#btnCalClear').addEventListener('click', clearCalibration);

    // teste
    $('#btnStart').addEventListener('click', () => {
      audioCtx();
      startTrial(false);
    });
    $('#btnDemo').addEventListener('click', () => {
      audioCtx();
      startTrial(true);
    });
    $('#btnFinish').addEventListener('click', () => finishTrial('manual'));
    $('#btnCancel').addEventListener('click', () => cancelTrial());

    // resultado
    $('#btnSave').addEventListener('click', saveTrial);
    $('#btnCsv').addEventListener('click', exportTrialCsv);
    $('#btnJson').addEventListener('click', exportTrialJson);
    $('#btnNew').addEventListener('click', () => {
      state.summary = null;
      showView('home');
      updateBanner();
    });

    // histórico
    $('#btnHistCsv').addEventListener('click', exportHistoryCsv);
    $('#btnHistClear').addEventListener('click', () => {
      if (!confirm('Apagar todos os testes salvos neste aparelho?')) return;
      try {
        localStorage.removeItem(LS_TRIALS);
      } catch (e) {}
      renderHistory();
      toast('Histórico apagado.');
    });
    $('#histList').addEventListener('click', (e) => {
      const item = e.target.closest('.hist-item');
      if (!item) return;
      const t = loadTrials().find((x) => x.id === item.dataset.id);
      if (!t) return;
      state.summary = t.summary;
      state.curve = t.curve || [];
      state.events = [];
      state.saved = true;
      state.trial = { participant: t.participant, placement: t.placement, demo: t.demo, distanceM: (t.summary || {}).distanceM };
      showView('result');
      renderResult(t.summary);
    });

    window.addEventListener('resize', () => {
      if (state.summary && state.view === 'result') {
        drawChart($('#resChart'), state.curve, state.events, {
          t0: state.summary.t0,
          tEnd: state.summary.tEnd,
        });
      }
    });

    // segundo plano interrompe a coleta
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && state.calibRunning) {
        cancelCalibration(true);
        toast('Calibração cancelada: o app foi para segundo plano.', 4500);
        return;
      }
      if (document.hidden && (state.running || state.preparing)) {
        cancelTrial();
        toast('Teste cancelado: o app foi para segundo plano.', 4500);
      } else if (!document.hidden && state.running && 'wakeLock' in navigator) {
        requestWakeLock();
      }
    });

    // modo navegador apenas: remove qualquer service worker registrado anteriormente
    if ('serviceWorker' in navigator) {
      try {
        navigator.serviceWorker.getRegistrations().then((regs) => {
          regs.forEach((r) => r.unregister());
        });
      } catch (e) {}
    }

    renderHistory();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
