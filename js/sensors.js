/* =========================================================================
   TUG-IMU · aquisição de sensores
   Tenta a Generic Sensor API (Chrome/Android, ~100 Hz) e, se não houver
   leitura real, cai para DeviceMotionEvent (iOS/Safari e demais, ~60 Hz).

   Requer contexto seguro (HTTPS ou localhost). Em HTTP a aquisição falha.
   ========================================================================= */
(function (root) {
  'use strict';

  const RAD = Math.PI / 180;

  class SensorHub {
    constructor() {
      this.onSample = null;
      this.onStatus = null;
      this.mode = null; // 'generic' | 'devicemotion' | null
      this.running = false;
      this.error = null;
      this.count = 0;
      this.hz = 0;
      this.last = null;
      this._t0 = null;
      this._n = 0;
      this._gyro = { x: 0, y: 0, z: 0 };
      this._acc = null;
      this._gyr = null;
      this._dmHandler = null;
    }

    static diagnostics() {
      const hasDM = typeof window !== 'undefined' && 'DeviceMotionEvent' in window;
      return {
        secure: typeof window !== 'undefined' ? !!window.isSecureContext : false,
        generic: typeof window !== 'undefined' && 'Accelerometer' in window && 'Gyroscope' in window,
        deviceMotion: hasDM,
        needsPermission: hasDM && typeof window.DeviceMotionEvent.requestPermission === 'function',
      };
    }

    status() {
      return {
        mode: this.mode,
        running: this.running,
        error: this.error,
        hz: Math.round(this.hz),
        count: this.count,
      };
    }

    _emit(sample) {
      this.count++;
      this._n++;
      const t = sample.t;
      if (this._t0 == null) this._t0 = t;
      else if (t - this._t0 >= 1000) {
        this.hz = (this._n * 1000) / (t - this._t0);
        this._t0 = t;
        this._n = 0;
        if (this.onStatus) this.onStatus(this.status());
      }
      this.last = sample;
      if (this.onSample) this.onSample(sample);
    }

    /** Espera a primeira amostra real; evita "sucesso" falso em sensores mudos. */
    _waitFirst(timeoutMs) {
      const orig = this.onSample;
      return new Promise((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          this.onSample = orig;
          reject(new Error(this.error || 'Nenhuma leitura recebida do sensor.'));
        }, timeoutMs);
        this.onSample = (s) => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            this.onSample = orig;
            resolve();
          }
          if (orig) orig(s);
        };
      });
    }

    async start() {
      if (this.running) return this.status();
      this.error = null;
      this.count = 0;
      this._t0 = null;
      this._n = 0;

      // 1) Generic Sensor API
      if (SensorHub.diagnostics().generic) {
        try {
          await this._startGeneric();
          this.running = true;
          this.mode = 'generic';
          if (this.onStatus) this.onStatus(this.status());
          return this.status();
        } catch (e) {
          this.error = 'IMU indisponível: ' + (e && e.message ? e.message : e);
          this._stopGeneric();
        }
      }

      // 2) DeviceMotionEvent
      try {
        await this._startDeviceMotion();
        this.running = true;
        this.mode = 'devicemotion';
        if (this.onStatus) this.onStatus(this.status());
        return this.status();
      } catch (e) {
        this.error = e && e.message ? e.message : String(e);
        this.running = false;
        this.mode = null;
        if (this.onStatus) this.onStatus(this.status());
        throw e;
      }
    }

    async _startGeneric() {
      if (typeof Accelerometer === 'undefined' || typeof Gyroscope === 'undefined') {
        throw new Error('API não suportada');
      }
      const acc = new Accelerometer({ frequency: 60, referenceFrame: 'device' });
      const gyr = new Gyroscope({ frequency: 60, referenceFrame: 'device' });
      acc.addEventListener('reading', () => {
        if (acc.x == null) return;
        this._emit({
          t: performance.now(),
          ax: acc.x,
          ay: acc.y,
          az: acc.z,
          gx: this._gyro.x,
          gy: this._gyro.y,
          gz: this._gyro.z,
        });
      });
      gyr.addEventListener('reading', () => {
        if (gyr.x == null) return;
        this._gyro = { x: gyr.x, y: gyr.y, z: gyr.z };
      });
      const onError = (e) => {
        this.error = 'Sensor: ' + (e.error && e.error.name ? e.error.name : 'erro');
        this.running = false;
      };
      acc.addEventListener('error', onError);
      gyr.addEventListener('error', onError);
      this._acc = acc;
      this._gyr = gyr;
      acc.start();
      gyr.start();
      await this._waitFirst(1300);
    }

    _stopGeneric() {
      try {
        if (this._acc) this._acc.stop();
      } catch (e) {}
      try {
        if (this._gyr) this._gyr.stop();
      } catch (e) {}
      this._acc = null;
      this._gyr = null;
    }

    async _startDeviceMotion() {
      if (!('DeviceMotionEvent' in window)) {
        throw new Error('Este navegador não expõe movimento (DeviceMotion).');
      }
      if (typeof window.DeviceMotionEvent.requestPermission === 'function') {
        const res = await window.DeviceMotionEvent.requestPermission();
        if (res !== 'granted') throw new Error('Permissão de movimento negada.');
      }
      this._dmHandler = (e) => {
        const a = e.accelerationIncludingGravity;
        if (!a || a.x == null) return;
        const r = e.rotationRate;
        if (r && r.alpha != null) {
          // DeviceMotionEvent: alpha = eixo z, beta = eixo x, gamma = eixo y (graus/s)
          this._gyro = { x: (r.beta || 0) * RAD, y: (r.gamma || 0) * RAD, z: (r.alpha || 0) * RAD };
        }
        this._emit({
          t: performance.now(),
          ax: a.x,
          ay: a.y,
          az: a.z,
          gx: this._gyro.x,
          gy: this._gyro.y,
          gz: this._gyro.z,
        });
      };
      window.addEventListener('devicemotion', this._dmHandler, { passive: true });
      try {
        await this._waitFirst(1800);
      } catch (e) {
        window.removeEventListener('devicemotion', this._dmHandler);
        this._dmHandler = null;
        throw new Error('Nenhum evento de movimento recebido. Verifique HTTPS e a permissão do navegador.');
      }
    }

    stop() {
      this._stopGeneric();
      if (this._dmHandler) {
        window.removeEventListener('devicemotion', this._dmHandler);
        this._dmHandler = null;
      }
      this.running = false;
      this.mode = null;
      if (this.onStatus) this.onStatus(this.status());
    }
  }

  root.SensorHub = SensorHub;
})(window);
