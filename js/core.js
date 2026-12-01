/* =========================================================================
   TUG-IMU · núcleo de processamento
   Timed Up and Go instrumentado com IMU de smartphone.

   Este arquivo NÃO depende de DOM: roda no navegador (window.TUGCore)
   e também em Node (module.exports) para testes automatizados.

   Entrada: amostras { t(ms), ax, ay, az (m/s², inclui gravidade),
                        gx, gy, gz (rad/s) } no referencial do aparelho.
   Saída: postura do tronco calibrada (0 = em pé, 1 = sentado), passos,
          giro (yaw) e fases. O celular fica preso ao peito/esterno.
   ========================================================================= */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TUGCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEG = 180 / Math.PI;
  const RAD = Math.PI / 180;
  const G0 = 9.80665;

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const hypot3 = (x, y, z) => Math.sqrt(x * x + y * y + z * z);

  function median(arr) {
    if (!arr || !arr.length) return NaN;
    const s = arr.slice().sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function norm3(v) {
    const x = +v.x || 0,
      y = +v.y || 0,
      z = +v.z || 0;
    const n = hypot3(x, y, z) || 1;
    return { x: x / n, y: y / n, z: z / n };
  }

  function dot3(a, b) {
    return (a.x || 0) * (b.x || 0) + (a.y || 0) * (b.y || 0) + (a.z || 0) * (b.z || 0);
  }

  function angleDeg3(a, b) {
    return Math.acos(clamp(dot3(norm3(a), norm3(b)), -1, 1)) * DEG;
  }

  function percentile(arr, p) {
    if (!arr || !arr.length) return NaN;
    const s = arr.slice().sort((a, b) => a - b);
    const i = clamp(p, 0, 1) * (s.length - 1);
    const lo = Math.floor(i),
      hi = Math.ceil(i);
    return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (i - lo);
  }

  /* -----------------------------------------------------------------------
     Postura do tronco.
     Em vez de depender do ângulo da coxa, o app aprende dois vetores de
     gravidade — sentado e em pé — para a montagem real no peito. A postura
     é a projeção do vetor atual na reta entre esses dois referenciais.
     0 = em pé, 1 = sentado.
     ----------------------------------------------------------------------- */
  function defaultTrunkCalib() {
    const standUp = norm3({ x: 0.03, y: 0.981, z: 0.19 });
    const sitUp = norm3({ x: 0.05, y: 0.941, z: 0.335 });
    return {
      version: 2,
      placement: 'chest',
      source: 'default',
      participant: '',
      sitUp,
      standUp,
      separationDeg: angleDeg3(sitUp, standUp),
      postureValid: true,
      motionThreshold: 1.2,
      motionHoldMs: 90,
      settleMs: 220,
      minStandMs: 2200,
      postureHoldMs: 220,
      standThreshold: 0.38,
      sitThreshold: 0.62,
      quality: 'default',
      at: null,
    };
  }

  function postureOf(up, calib) {
    const c = calib || {};
    if (!c.sitUp || !c.standUp) return null;
    const dx = c.sitUp.x - c.standUp.x;
    const dy = c.sitUp.y - c.standUp.y;
    const dz = c.sitUp.z - c.standUp.z;
    const den = dx * dx + dy * dy + dz * dz;
    if (den < 1e-8) return null;
    const p =
      ((up.x - c.standUp.x) * dx + (up.y - c.standUp.y) * dy + (up.z - c.standUp.z) * dz) / den;
    return clamp(p, 0, 1.25);
  }

  function flexOf(theta, calib) {
    const c = calib || {};
    const sit = isFinite(c.sitTheta) ? c.sitTheta : 82;
    const stand = isFinite(c.standTheta) ? c.standTheta : 8;
    const range = Math.max(Math.abs(sit - stand), 12);
    const dir = sit >= stand ? 1 : -1;
    return clamp((dir * (theta - stand)) / range, 0, 1.25);
  }

  /* -----------------------------------------------------------------------
     Pipeline de sinal
     - direção da gravidade por passa-baixa (sem integração => sem deriva)
     - ângulo da coxa a partir da gravidade
     - viés do giroscópio estimado em repouso
     - rotação em torno do eixo vertical (yaw) por projeção do giroscópio
     - detecção de passos pela magnitude da aceleração
     ----------------------------------------------------------------------- */
  class TugPipeline {
    constructor(opts) {
      this.o = Object.assign(
        {
          gravityTau: 0.25, // s  · passa-baixa da direção da gravidade
          magTau: 0.65, // s  · média da magnitude (para tirar a componente DC)
          dynTau: 0.06, // s  · suavização do sinal dinâmico
          stepMinIntervalMs: 280,
          stepThresholdFloor: 0.55,
          stepThresholdDelta: 0.45,
          gyroStillDps: 14,
          gyroBiasTau: 1.2,
          yawDeadbandDps: 5,
        },
        opts || {}
      );
      this.calib = defaultTrunkCalib();
      this.reset();
    }

    reset() {
      this.t = null;
      this.up = null; // direção da gravidade (para onde aponta o "cima")
      this.magEma = null;
      this.dynSmooth = 0;
      this.dynAbs = 0;
      this.noise = 0.25;
      this.stepAbove = false;
      this.stepPeak = 0;
      this.stepAboveSince = 0;
      this.steps = 0;
      this.stepTimes = [];
      this.lastStepT = -1e9;
      this.firstStepT = null;
      this.gyroBias = { x: 0, y: 0, z: 0 };
      this.stillMs = 0;
      this.stationary = true;
      this.yaw = 0;
      this.theta = NaN;
      this.posture = 1;
      this.postureValid = false;
      this.gyroMag = 0;
      this.yawRate = 0;
      this.yawRateHP = 0;
      this.mag = G0;
      this.hz = 0;
      this._hzT = null;
      this._hzN = 0;
      this.last = null;
    }

    setCalib(c) {
      const merged = Object.assign({}, this.calib, c || {});
      if (merged.sitUp) merged.sitUp = norm3(merged.sitUp);
      if (merged.standUp) merged.standUp = norm3(merged.standUp);
      if (merged.sitUp && merged.standUp && !isFinite(merged.separationDeg)) {
        merged.separationDeg = angleDeg3(merged.sitUp, merged.standUp);
      }
      this.calib = merged;
      return this.calib;
    }

    /** Zera apenas o que é específico do teste (mantém gravidade e viés). */
    beginTrial() {
      this.yaw = 0;
      this.steps = 0;
      this.stepTimes = [];
      this.lastStepT = -1e9;
      this.firstStepT = null;
      this.stepAbove = false;
      this.stepPeak = 0;
    }

    push(s) {
      const t = s.t;
      let dt = this.t == null ? 1 / 60 : (t - this.t) / 1000;
      if (!isFinite(dt) || dt <= 0) dt = 1 / 60;
      dt = clamp(dt, 0.002, 0.1);
      this.t = t;

      const ax = +s.ax || 0,
        ay = +s.ay || 0,
        az = +s.az || 0;
      const wx = +s.gx || 0,
        wy = +s.gy || 0,
        wz = +s.gz || 0;

      const mag = hypot3(ax, ay, az) || G0;
      this.mag = mag;
      const nx = ax / mag,
        ny = ay / mag,
        nz = az / mag;

      // ---- direção da gravidade (EMA) ----
      if (!this.up) {
        this.up = { x: nx, y: ny, z: nz };
      } else {
        const k = 1 - Math.exp(-dt / this.o.gravityTau);
        const ux = this.up.x + k * (nx - this.up.x);
        const uy = this.up.y + k * (ny - this.up.y);
        const uz = this.up.z + k * (nz - this.up.z);
        const n = hypot3(ux, uy, uz) || 1;
        this.up = { x: ux / n, y: uy / n, z: uz / n };
      }
      const theta = Math.acos(clamp(this.up.y, -1, 1)) * DEG;
      this.theta = theta;

      // ---- postura do tronco (0 = em pé, 1 = sentado) ----
      const posture = postureOf(this.up, this.calib);
      this.posture = posture == null ? flexOf(theta, this.calib) : posture;
      this.postureValid = !!(
        this.calib &&
        this.calib.sitUp &&
        this.calib.standUp &&
        this.calib.postureValid !== false
      );
      const wmag = hypot3(wx, wy, wz);
      this.gyroMag = wmag * DEG;

      // ---- sinal dinâmico e passos ----
      if (this.magEma == null) this.magEma = mag;
      else this.magEma += (1 - Math.exp(-dt / this.o.magTau)) * (mag - this.magEma);
      const dynRaw = mag - this.magEma; // com sinal: 1 pico positivo por passada
      const dynAbs = Math.abs(dynRaw);
      const kd = 1 - Math.exp(-dt / this.o.dynTau);
      this.dynSmooth += kd * (dynRaw - this.dynSmooth);
      this.dynAbs += kd * (dynAbs - this.dynAbs);

      // piso de ruído: sobe devagar, desce rápido
      if (this.dynAbs < this.noise) this.noise += 0.06 * (this.dynAbs - this.noise);
      else this.noise += 0.0012 * (this.dynAbs - this.noise);
      if (!(this.noise >= 0)) this.noise = 0;

      let stepJust = false;
      const thr = Math.max(this.o.stepThresholdFloor, this.noise + this.o.stepThresholdDelta);
      if (!this.stepAbove && this.dynSmooth > thr) {
        this.stepAbove = true;
        this.stepPeak = this.dynSmooth;
        this.stepAboveSince = t;
      } else if (this.stepAbove) {
        if (this.dynSmooth > this.stepPeak) this.stepPeak = this.dynSmooth;
        const closedByDrop = this.dynSmooth < this.stepPeak * 0.5;
        const closedByTime = t - this.stepAboveSince > 700;
        if (closedByDrop || closedByTime) {
          // intervalo mínimo adaptativo: evita contar 2 picos na mesma passada
          let minGap = this.o.stepMinIntervalMs;
          const st = this.stepTimes;
          if (st.length >= 3) {
            const recent = [];
            for (let i = Math.max(1, st.length - 5); i < st.length; i++) recent.push(st[i] - st[i - 1]);
            const med = median(recent);
            if (med > 0) minGap = Math.max(minGap, med * 0.5);
          }
          if (closedByDrop && t - this.lastStepT >= minGap) {
            this.steps++;
            stepJust = true;
            this.lastStepT = t;
            this.stepTimes.push(t);
            if (this.firstStepT == null) this.firstStepT = t;
          }
          this.stepAbove = false;
        }
      }

      // ---- viés do giroscópio em repouso ----
      const still = this.dynAbs < 0.5 && this.gyroMag < this.o.gyroStillDps;
      this.stationary = still;
      if (still) {
        this.stillMs += dt * 1000;
        if (this.stillMs > 400) {
          const kb = 1 - Math.exp(-dt / this.o.gyroBiasTau);
          this.gyroBias.x += kb * (wx - this.gyroBias.x);
          this.gyroBias.y += kb * (wy - this.gyroBias.y);
          this.gyroBias.z += kb * (wz - this.gyroBias.z);
        }
      } else {
        this.stillMs = 0;
      }

      // ---- yaw: projeção do giroscópio no eixo vertical ----
      const cx = wx - this.gyroBias.x,
        cy = wy - this.gyroBias.y,
        cz = wz - this.gyroBias.z;
      const wUp = (cx * this.up.x + cy * this.up.y + cz * this.up.z) * DEG;
      this.yawRate = wUp;
      const dz = this.o.yawDeadbandDps;
      const rate = Math.abs(wUp) <= dz ? 0 : wUp - Math.sign(wUp) * dz;
      this.yawRateHP = rate;
      this.yaw += rate * dt;

      // ---- taxa de amostragem observada ----
      this._hzN++;
      if (this._hzT == null) this._hzT = t;
      else if (t - this._hzT >= 1000) {
        this.hz = (this._hzN * 1000) / (t - this._hzT);
        this._hzT = t;
        this._hzN = 0;
      }

      const flex = this.posture;
      const d = {
        t,
        dt,
        ax,
        ay,
        az,
        wx,
        wy,
        wz,
        mag,
        up: this.up,
        theta,
        posture: this.posture,
        postureValid: this.postureValid,
        flex,
        gyroMag: this.gyroMag,
        yaw: this.yaw,
        yawRate: this.yawRate,
        yawRateHP: this.yawRateHP,
        steps: this.steps,
        stepJust,
        stepTimes: this.stepTimes,
        lastStepT: this.lastStepT,
        firstStepT: this.firstStepT,
        stationary: this.stationary,
        dyn: this.dynAbs,
        dynSigned: this.dynSmooth,
        hz: this.hz,
      };
      this.last = d;
      return d;
    }
  }

  /* -----------------------------------------------------------------------
     Máquina de estados do TUG com o celular no tronco.

     O levantar/sentar não é mais lido por um ângulo fixo da coxa. A postura
     vem do perfil calibrado do paciente (vetores de gravidade sentado/em pé)
     e cada transição é confirmada por um pico de aceleração. Se a separação
     entre as posturas for pequena, a máquina usa a sequência dos eventos
     (primeiro levantar, depois sentar) como reserva.
     ----------------------------------------------------------------------- */
  class TugDetector {
    constructor(opts) {
      this.o = Object.assign(
        {
          standThreshold: 0.38,
          sitThreshold: 0.62,
          postureHoldMs: 220,
          postureValid: true,
          motionThreshold: 1.1,
          motionHoldMs: 80,
          burstGapMs: 150,
          settleMs: 220,
          minStandMs: 2200,
          sitQuietMs: 850,
          turnRateDps: 25,
          turnRateHoldMs: 100,
          turnEndRateDps: 18,
          turnEndHoldMs: 220,
          minTurnDeg: 55,
          minStepsForTurn: 2,
          maxTrialMs: 90000,
        },
        opts || {}
      );
      this.reset();
    }

    reset() {
      this.state = 'READY';
      this.t0 = null;
      this.lastT = null;
      this.tEnd = null;
      this.motionT = null;
      this.standT = null;
      this.turnStartT = null;
      this.turnEndT = null;
      this.turnAngle = null;
      this.turnDir = 0;
      this.sitT = null;
      this.stepsAtStand = 0;
      this.stepsTotal = 0;
      this.firstStepT = null;
      this.lastStepT = null;
      this.events = [];
      this._since = {};
      this.yawRef = 0;
      this.posture = 1;
      this._burst = null;
      this._lastBurst = null;
      this._lastHotT = -1e9;
      this._lowSince = null;
      this._highSince = null;
    }

    start(t0) {
      this.reset();
      this.state = 'SITTING';
      this.t0 = t0;
    }

    stop(t) {
      if (this.tEnd == null) this.tEnd = t != null ? t : this.lastT;
      this.state = 'DONE';
    }

    _hold(key, cond, t, ms) {
      if (!cond) {
        this._since[key] = null;
        return false;
      }
      if (this._since[key] == null) this._since[key] = t;
      return t - this._since[key] >= ms;
    }

    _recentBurstEnd(t) {
      const b = this._lastBurst;
      if (b && !b.used && t - b.end <= 2000) {
        b.used = true;
        return b.end;
      }
      return t;
    }

    _markStand(t, d, out) {
      if (this.standT != null) return;
      this.standT = this._recentBurstEnd(t);
      if (this.motionT == null) this.motionT = this.standT;
      this.state = 'STANDING';
      this.stepsAtStand = d ? d.steps : 0;
      this._lowSince = null;
      this._since = {};
      out.push({ type: 'standUp', t: this.standT });
    }

    _markSit(t, out) {
      if (this.sitT != null) return;
      this.sitT = t;
      this.tEnd = t;
      this.state = 'DONE';
      this._highSince = null;
      out.push({ type: 'sitDown', t: this.sitT });
    }

    push(d) {
      if (this.state === 'READY' || this.state === 'DONE') return [];
      const out = [];
      const t = d.t;
      this.lastT = t;
      this.stepsTotal = d.steps;
      if (d.firstStepT != null && this.firstStepT == null) this.firstStepT = d.firstStepT;
      if (d.steps > 0) this.lastStepT = d.lastStepT;

      if (t - this.t0 > this.o.maxTrialMs) {
        this.stop(t);
        out.push({ type: 'timeout', t });
        return out;
      }

      const posture = isFinite(d.flex) ? d.flex : 1;
      this.posture = posture;
      const pv = !!this.o.postureValid && d.postureValid !== false;
      const motion = isFinite(d.dyn) ? d.dyn : 0;
      const hot = motion >= this.o.motionThreshold;

      // ---- rajada de movimento (aceleração dinâmica) ----
      if (hot) {
        if (!this._burst) this._burst = { start: t, end: t, peak: motion };
        else {
          this._burst.end = t;
          if (motion > this._burst.peak) this._burst.peak = motion;
        }
        this._lastHotT = t;
      } else if (this._burst && t - this._lastHotT >= this.o.burstGapMs) {
        this._lastBurst = {
          start: this._burst.start,
          end: this._burst.end,
          peak: this._burst.peak,
          closedAt: t,
          used: false,
        };
        this._burst = null;
      }

      // ---- início do movimento (reação) ----
      if (this.motionT == null) {
        if (hot && this._burst) {
          this.motionT = this._burst.start;
          out.push({ type: 'motionStart', t: this.motionT });
        } else if (pv && posture < 0.82) {
          this.motionT = t;
          out.push({ type: 'motionStart', t });
        }
      }

      // ---- candidatos de postura ----
      if (pv) {
        if (posture <= this.o.standThreshold) {
          if (this._lowSince == null) this._lowSince = t;
        } else {
          this._lowSince = null;
        }
        if (posture >= this.o.sitThreshold) {
          if (this._highSince == null) this._highSince = t;
        } else {
          this._highSince = null;
        }
      } else {
        this._lowSince = null;
        this._highSince = null;
      }

      // ---- levantar ----
      if (this.state === 'SITTING') {
        let trigger = null;
        if (pv && this._lowSince != null && t - this._lowSince >= this.o.postureHoldMs) {
          trigger = t;
        } else if (
          !pv &&
          this._lastBurst &&
          !this._lastBurst.used &&
          t - this._lastBurst.closedAt >= this.o.settleMs &&
          this._lastBurst.peak >= this.o.motionThreshold
        ) {
          trigger = this._lastBurst.end;
        }
        if (trigger != null) this._markStand(trigger, d, out);
      }

      // ---- marcha ----
      if (this.state === 'STANDING' && d.stepJust) {
        this.state = 'WALKING_OUT';
        this.stepsAtStand = d.steps - 1;
        out.push({ type: 'walkStart', t });
      }

      // ---- giro ----
      if (
        this.state === 'WALKING_OUT' &&
        d.steps - this.stepsAtStand >= this.o.minStepsForTurn
      ) {
        if (
          this._hold('turnRate', Math.abs(d.yawRateHP) > this.o.turnRateDps, t, this.o.turnRateHoldMs)
        ) {
          this.turnStartT = this._since.turnRate;
          this.turnDir = Math.sign(d.yawRateHP) || 1;
          const backMs = t - this.turnStartT;
          this.yawRef = d.yaw - (d.yawRateHP * backMs) / 1000;
          this.state = 'TURNING';
          out.push({ type: 'turnStart', t: this.turnStartT });
        }
      }

      if (this.state === 'TURNING') {
        this.turnAngle = d.yaw - this.yawRef;
        if (
          this._hold(
            'turnEnd',
            Math.abs(d.yawRateHP) < this.o.turnEndRateDps,
            t,
            this.o.turnEndHoldMs
          )
        ) {
          if (Math.abs(this.turnAngle) >= this.o.minTurnDeg) {
            this.turnEndT = this._since.turnEnd;
            this.state = 'WALKING_BACK';
            out.push({ type: 'turnEnd', t: this.turnEndT, angle: this.turnAngle });
          } else {
            this.state = 'WALKING_OUT';
            this.turnStartT = null;
            this.turnEndT = null;
            this.turnAngle = null;
            this.yawRef = 0;
            this._since.turnRate = null;
            this._since.turnEnd = null;
          }
        }
      }

      // ---- sentar (fim do teste) ----
      if (this.standT != null && this.state !== 'SITTING' && this.state !== 'DONE') {
        let trigger = null;
        if (
          pv &&
          this._highSince != null &&
          t - this._highSince >= this.o.postureHoldMs &&
          t - this.standT >= this.o.minStandMs
        ) {
          trigger = t;
        } else if (
          !pv &&
          this._lastBurst &&
          !this._lastBurst.used &&
          t - this._lastBurst.closedAt >= this.o.settleMs &&
          t - this.standT >= this.o.minStandMs &&
          t - this.lastStepT > this.o.sitQuietMs &&
          this._lastBurst.peak >= this.o.motionThreshold * 1.15
        ) {
          trigger = this._lastBurst.end;
        }
        if (trigger != null) {
          // sem postura confiável, o impacto da rajada marca o sentar
          if (!pv && this._lastBurst) this._lastBurst.used = true;
          this._markSit(trigger, out);
        }
      }

      if (out.length) this.events = this.events.concat(out);
      return out;
    }
  }

  /* -----------------------------------------------------------------------
     Resumo do teste
     ----------------------------------------------------------------------- */
  function summarize(det, opts) {
    const o = Object.assign({ distanceM: 3 }, opts || {});
    const tEnd = det.tEnd != null ? det.tEnd : det.lastT;
    const t0 = det.t0;
    const span = (a, b) => (a != null && b != null && b >= a ? (b - a) / 1000 : null);

    const totalS = span(t0, tEnd);
    const reactionS = span(t0, det.motionT);
    const sitToStandS = span(det.motionT != null ? det.motionT : t0, det.standT);
    const walkOutS = span(det.standT, det.turnStartT);
    const turnS = span(det.turnStartT, det.turnEndT);
    const walkBackS = span(det.turnEndT, det.lastStepT);
    const sitDownS = span(det.lastStepT, det.sitT);

    const steps = det.stepsTotal || 0;
    const stepSpanS =
      det.firstStepT != null && det.lastStepT != null ? (det.lastStepT - det.firstStepT) / 1000 : null;
    const cadence = steps > 1 && stepSpanS > 0.8 ? ((steps - 1) / stepSpanS) * 60 : null;

    const walkTime = walkOutS != null && walkBackS != null ? walkOutS + walkBackS : null;
    const gaitSpeed = walkTime && walkTime > 0 ? (2 * o.distanceM) / walkTime : null;

    const warnings = [];
    if (!det.standT) warnings.push('Levantar não detectado');
    if (!det.turnStartT) warnings.push('Giro não detectado');
    if (!det.sitT) warnings.push('Sentar não detectado (teste incompleto)');
    if (steps > 0 && steps < 4) warnings.push('Poucos passos detectados');
    if (totalS != null && totalS > 60) warnings.push('Duração acima de 60 s');

    return {
      startedAt: null,
      t0,
      tEnd,
      totalS,
      reactionS,
      sitToStandS,
      walkOutS,
      turnS,
      walkBackS,
      sitDownS,
      steps,
      cadence,
      gaitSpeed,
      distanceM: o.distanceM,
      turnAngleDeg: det.turnAngle,
      turnDir: det.turnDir,
      complete: !!(det.standT && det.sitT),
      warnings,
      phases: [
        { key: 'reaction', label: 'Reação', s: reactionS },
        { key: 'sitToStand', label: 'Levantar', s: sitToStandS },
        { key: 'walkOut', label: 'Ida', s: walkOutS },
        { key: 'turn', label: 'Giro', s: turnS },
        { key: 'walkBack', label: 'Volta', s: walkBackS },
        { key: 'sitDown', label: 'Sentar', s: sitDownS },
      ],
      classification: classify(totalS),
    };
  }

  function classify(totalS) {
    if (totalS == null || !isFinite(totalS)) {
      return { level: '—', label: 'sem dados', tone: 'neutral', note: '' };
    }
    if (totalS < 10) {
      return { level: 'A', label: 'Independente', tone: 'good', note: '< 10 s' };
    }
    if (totalS < 20) {
      return { level: 'B', label: 'Independência parcial', tone: 'warn', note: '10–19 s' };
    }
    return { level: 'C', label: 'Necessita assistência', tone: 'bad', note: '≥ 20 s' };
  }

  /* -----------------------------------------------------------------------
     Análise da calibração guiada do tronco.

     Recebe as amostras brutas e as fases cronometradas pelo assistente:
       phases = [{ key, pose: 'sit'|'stand', t0, t1 }]  (ms, relógio das amostras)

     Aprende, para aquele paciente e aquela montagem no peito:
       - vetores de gravidade médios sentado (sitUp) e em pé (standUp);
       - separação angular entre as posturas e a dispersão de cada uma;
       - piso de ruído e ajuste dos tempos de estabilização;
       - limiar de rajada de aceleração usado para confirmar as transições.

     Se a separação for pequena, postureValid=false e o detector passa a usar
     a sequência de eventos (rajadas) em vez do ângulo — e a qualidade fica
     marcada como 'weak'.
     ----------------------------------------------------------------------- */
  function analyzeTrunkCalibration(samples, phases, opts) {
    const o = Object.assign(
      {
        participant: '',
        minSeparationDeg: 4,
        goodSeparationDeg: 7,
        goodNoiseDeg: 4,
        goodSpreadDeg: 6,
        windowStart: 0.5,
        windowEnd: 0.95,
        motionThreshold: 1.2,
        motionHoldMs: 90,
        settleMs: 220,
        minStandMs: 2200,
        postureHoldMs: 220,
        standThreshold: 0.38,
        sitThreshold: 0.62,
      },
      opts || {}
    );

    const profile = {
      version: 2,
      placement: 'chest',
      source: 'calibration',
      participant: o.participant || '',
      sitUp: null,
      standUp: null,
      separationDeg: 0,
      postureValid: false,
      motionThreshold: o.motionThreshold,
      motionHoldMs: o.motionHoldMs,
      settleMs: o.settleMs,
      minStandMs: o.minStandMs,
      postureHoldMs: o.postureHoldMs,
      standThreshold: o.standThreshold,
      sitThreshold: o.sitThreshold,
      quality: 'invalid',
      noiseDeg: null,
      cycles: 0,
      at: new Date().toISOString(),
      details: { reason: 'sem amostras', phases: 0 },
    };

    if (!samples || !samples.length) return profile;
    const s = samples
      .filter((x) => x && isFinite(x.t) && isFinite(x.ax) && isFinite(x.ay) && isFinite(x.az))
      .slice()
      .sort((a, b) => a.t - b.t);
    if (s.length < 30) {
      profile.details.reason = 'amostras insuficientes';
      return profile;
    }

    const poseOf = (p) => {
      const k = String(p.pose || p.key || p.label || '').toLowerCase();
      if (/^sit|sent/.test(k)) return 'sit';
      if (/^stand|levant|pé|\bem pe\b/.test(k)) return 'stand';
      return null;
    };

    const list = [];
    for (const p of phases || []) {
      const a = p.t0 != null ? +p.t0 : p.startMs != null ? +p.startMs : NaN;
      const b = p.t1 != null ? +p.t1 : p.endMs != null ? +p.endMs : NaN;
      const pose = poseOf(p);
      if (!pose || !isFinite(a) || !isFinite(b) || b <= a) continue;
      list.push({ pose, key: p.key || p.label || pose, t0: a, t1: b });
    }
    list.sort((a, b) => a.t0 - b.t0);
    profile.details.phases = list.length;
    if (!list.some((p) => p.pose === 'sit') || !list.some((p) => p.pose === 'stand')) {
      profile.details.reason = 'faltam fases sentado ou em pé';
      return profile;
    }

    // ---- janela estável de cada fase (evita a transição logo após o aviso) ----
    const windowOf = (p) => {
      const dur = p.t1 - p.t0;
      const a = p.t0 + dur * o.windowStart;
      const b = p.t0 + dur * o.windowEnd;
      return s.filter((x) => x.t >= a && x.t <= b);
    };
    const unit = (q) => {
      const m = hypot3(q.ax, q.ay, q.az) || 1;
      return { x: q.ax / m, y: q.ay / m, z: q.az / m };
    };

    const phaseMeans = [];
    let noiseAcc = 0;
    let noiseW = 0;
    for (const p of list) {
      const win = windowOf(p);
      if (win.length < 8) continue;
      let x = 0,
        y = 0,
        z = 0;
      for (const q of win) {
        const u = unit(q);
        x += u.x;
        y += u.y;
        z += u.z;
      }
      const mean = norm3({ x, y, z });
      let sq = 0;
      for (const q of win) {
        const a = Math.acos(clamp(dot3(unit(q), mean), -1, 1)) * DEG;
        sq += a * a;
      }
      const noise = Math.sqrt(sq / win.length);
      noiseAcc += noise * win.length;
      noiseW += win.length;
      phaseMeans.push({ pose: p.pose, key: p.key, mean, noise, n: win.length });
    }

    const sitPhases = phaseMeans.filter((p) => p.pose === 'sit');
    const standPhases = phaseMeans.filter((p) => p.pose === 'stand');
    const combine = (arr) => {
      let x = 0,
        y = 0,
        z = 0,
        n = 0;
      for (const q of arr) {
        x += q.mean.x * q.n;
        y += q.mean.y * q.n;
        z += q.mean.z * q.n;
        n += q.n;
      }
      return n ? norm3({ x, y, z }) : null;
    };
    const sitUp = combine(sitPhases);
    const standUp = combine(standPhases);
    if (!sitUp || !standUp) {
      profile.details.reason = 'janelas estáveis sem leituras suficientes';
      return profile;
    }

    const separationDeg = angleDeg3(sitUp, standUp);
    const noiseDeg = noiseW ? noiseAcc / noiseW : 0;
    const spreadOf = (arr, ref) =>
      arr.length ? Math.max.apply(null, arr.map((q) => angleDeg3(q.mean, ref))) : 0;
    const sitSpread = spreadOf(sitPhases, sitUp);
    const standSpread = spreadOf(standPhases, standUp);
    const cycles = Math.min(sitPhases.length, standPhases.length);

    // ---- rajadas nas trocas de postura (calibram o limiar de movimento) ----
    const peaks = [];
    for (let i = 1; i < list.length; i++) {
      const p = list[i];
      if (p.pose === list[i - 1].pose) continue;
      const a = p.t0;
      const b = p.t0 + Math.min(2500, (p.t1 - p.t0) * 0.6);
      let peak = 0;
      let gyro = 0;
      for (const q of s) {
        if (q.t < a) continue;
        if (q.t > b) break;
        const m = hypot3(q.ax, q.ay, q.az);
        peak = Math.max(peak, Math.abs(m - G0));
        gyro = Math.max(gyro, hypot3(q.gx || 0, q.gy || 0, q.gz || 0) * DEG);
      }
      if (peak > 0) peaks.push({ key: p.key, pose: p.pose, peak, gyro });
    }
    const peakMed = median(peaks.map((p) => p.peak));

    profile.sitUp = sitUp;
    profile.standUp = standUp;
    profile.separationDeg = separationDeg;
    profile.noiseDeg = noiseDeg;
    profile.cycles = cycles;
    profile.postureValid = separationDeg >= o.minSeparationDeg && cycles >= 2;
    if (isFinite(peakMed)) {
      // na reserva por eventos, a rajada precisa ser um pouco mais sensível
      const scale = profile.postureValid ? 0.3 : 0.26;
      profile.motionThreshold = clamp(peakMed * scale, 0.8, 2.6);
    }

    // limiares simétricos, mais folgados quando o sinal é ruidoso
    const ratio = noiseDeg / Math.max(separationDeg, 1);
    const margin = clamp(0.14 + ratio * 0.18, 0.16, 0.3);
    profile.standThreshold = 0.5 - margin;
    profile.sitThreshold = 0.5 + margin;
    profile.postureHoldMs = Math.round(clamp(160 + noiseDeg * 25, 190, 480));

    profile.postureValid = separationDeg >= o.minSeparationDeg && cycles >= 2;
    if (cycles < 2) {
      profile.quality = 'invalid';
      profile.details.reason = 'menos de dois ciclos completos; repita a calibração';
    } else if (!profile.postureValid) {
      profile.quality = 'weak';
      profile.details.reason =
        'sentado e em pé ficaram quase na mesma orientação; o app usará a sequência de eventos';
    } else if (
      separationDeg >= o.goodSeparationDeg &&
      noiseDeg <= o.goodNoiseDeg &&
      Math.max(sitSpread, standSpread) <= o.goodSpreadDeg
    ) {
      profile.quality = 'good';
      profile.details.reason = 'posturas bem separadas e repetíveis';
    } else {
      profile.quality = 'weak';
      profile.details.reason = 'perfil utilizável, mas com variabilidade entre os ciclos';
    }

    profile.details.sitSpreadDeg = sitSpread;
    profile.details.standSpreadDeg = standSpread;
    profile.details.sitCycles = sitPhases.length;
    profile.details.standCycles = standPhases.length;
    profile.details.transitionPeaks = peaks;
    profile.details.medianPeak = isFinite(peakMed) ? peakMed : null;
    profile.details.sampleCount = s.length;
    return profile;
  }


  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function simulateTUG(cfg) {
    cfg = cfg || {};
    const fs = cfg.fs || 60;
    const calib = Object.assign(defaultTrunkCalib(), cfg.calib || {});
    const standUp = norm3(calib.standUp);
    const sitUp = norm3(calib.sitUp);
    // tempos de configuração em ms; internamente trabalhamos em segundos
    const tGo = (cfg.tGo != null ? cfg.tGo : 1500) / 1000;
    const tSitEnd = (cfg.tSitEnd != null ? cfg.tSitEnd : 2000) / 1000;
    const tStandEnd = (cfg.tStandEnd != null ? cfg.tStandEnd : 3300) / 1000;
    const tWalkOutEnd = (cfg.tWalkOutEnd != null ? cfg.tWalkOutEnd : 5900) / 1000;
    const tTurnEnd = (cfg.tTurnEnd != null ? cfg.tTurnEnd : 7300) / 1000;
    const tWalkBackEnd = (cfg.tWalkBackEnd != null ? cfg.tWalkBackEnd : 10100) / 1000;
    const tSitEnd2 = (cfg.tSitEnd2 != null ? cfg.tSitEnd2 : 11400) / 1000;
    const tTotal = (cfg.tTotal != null ? cfg.tTotal : 12600) / 1000;
    const bounceAmp = cfg.bounceAmp != null ? cfg.bounceAmp : 2.3;
    const stepHz = cfg.stepHz != null ? cfg.stepHz : 1.55;
    const turnDeg = cfg.turnDeg != null ? cfg.turnDeg : 180;
    const noiseA = cfg.noiseA != null ? cfg.noiseA : 0.06;
    const noiseG = cfg.noiseG != null ? cfg.noiseG : 0.004;
    const bias = cfg.gyroBias || { x: 0.004, y: -0.003, z: 0.002 };
    const rand = mulberry32(cfg.seed || 42);
    const gauss = () => {
      let u = 0,
        v = 0;
      while (!u) u = rand();
      while (!v) v = rand();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    };
    const smooth = (x) => {
      x = clamp(x, 0, 1);
      return x * x * (3 - 2 * x);
    };

    // postura: 1 = sentado, 0 = em pé
    const postureAt = (t) => {
      if (t < tSitEnd) return 1;
      if (t < tStandEnd) return 1 - smooth((t - tSitEnd) / (tStandEnd - tSitEnd));
      if (t < tWalkBackEnd) return 0;
      if (t < tSitEnd2) return smooth((t - tWalkBackEnd) / (tSitEnd2 - tWalkBackEnd));
      return 1;
    };

    // direção da gravidade no referencial do aparelho (tronco)
    const upAt = (t) => {
      const p = postureAt(t);
      let x = standUp.x + (sitUp.x - standUp.x) * p;
      let y = standUp.y + (sitUp.y - standUp.y) * p;
      let z = standUp.z + (sitUp.z - standUp.z) * p;
      // leve balanço do tronco, sem mudar a postura média
      x += 0.012 * Math.sin(2 * Math.PI * 0.35 * t);
      z += 0.008 * Math.sin(2 * Math.PI * 0.27 * t + 1.1);
      const n = Math.hypot(x, y, z) || 1;
      return { x: x / n, y: y / n, z: z / n };
    };

    // rajada de aceleração em duas fases (arranque + frenagem)
    const burst = (t, start, dur, amp) => {
      if (t < start || t > start + dur) return 0;
      const u = (t - start) / dur;
      return amp * Math.sin(2 * Math.PI * u) * Math.sin(Math.PI * u);
    };

    const yawAt = (t) => {
      if (t <= tWalkOutEnd) return 0;
      if (t >= tTurnEnd) return turnDeg;
      return turnDeg * smooth((t - tWalkOutEnd) / (tTurnEnd - tWalkOutEnd));
    };

    const samples = [];
    const n = Math.round(tTotal * fs);
    for (let i = 0; i < n; i++) {
      const t = i / fs;
      const up = upAt(t);
      const up1 = upAt(t + 0.001);
      const dyaw = ((yawAt(t + 1e-4) - yawAt(t - 1e-4)) / 2e-4) * RAD; // rad/s

      // aceleração linear: oscilação da marcha, impacto do passo e transições
      let lin = 0;
      const walking = t > tStandEnd + 0.1 && t < tWalkBackEnd - 0.1;
      if (walking) {
        const ph = 2 * Math.PI * stepHz * (t - tStandEnd);
        lin += 0.6 * Math.sin(ph);
        lin += bounceAmp * Math.pow(Math.max(0, Math.sin(ph)), 10);
        if (t > tWalkOutEnd && t < tTurnEnd) lin *= 0.5; // durante o giro
      }
      lin += burst(t, tSitEnd + 0.05, 0.9, 6.0); // levantar
      lin += burst(t, tWalkBackEnd + 0.05, 0.9, 5.2); // sentar

      const g = G0 + lin;
      const ax = g * up.x + noiseA * gauss();
      const ay = g * up.y + noiseA * gauss();
      const az = g * up.z + noiseA * gauss();

      // giroscópio: rotação da gravidade (ω = u × du/dt) + giro em torno da vertical
      const dux = (up1.x - up.x) / 0.001;
      const duy = (up1.y - up.y) / 0.001;
      const duz = (up1.z - up.z) / 0.001;
      const gx = up.y * duz - up.z * duy + dyaw * up.x + bias.x + noiseG * gauss();
      const gy = up.z * dux - up.x * duz + dyaw * up.y + bias.y + noiseG * gauss();
      const gz = up.x * duy - up.y * dux + dyaw * up.z + bias.z + noiseG * gauss();

      samples.push({ t: Math.round(t * 1000), ax, ay, az, gx, gy, gz });
    }

    const walkDurS = tWalkBackEnd - tStandEnd;
    return {
      samples,
      calib,
      truth: {
        tGo: Math.round(tGo * 1000),
        tSitEnd: Math.round(tSitEnd * 1000),
        tStandEnd: Math.round(tStandEnd * 1000),
        tTurnEnd: Math.round(tTurnEnd * 1000),
        tSitEnd2: Math.round(tSitEnd2 * 1000),
        totalS: tSitEnd2 - tGo,
        turnDeg,
        approxSteps: Math.round(walkDurS * stepHz),
      },
    };
  }

  return {
    TugPipeline,
    TugDetector,
    defaultTrunkCalib,
    analyzeTrunkCalibration,
    postureOf,
    flexOf,
    norm3,
    dot3,
    angleDeg3,
    percentile,
    summarize,
    classify,
    simulateTUG,
    median,
    clamp,
    DEG,
    RAD,
    G0,
  };
});
